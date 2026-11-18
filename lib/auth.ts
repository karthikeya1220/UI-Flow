import { createClient as createServerSupabaseClient } from '@/lib/supabase/server';
import { db } from '@/configs/db';
import { usersTable } from '@/configs/schema';
import { eq, and, isNull, sql } from 'drizzle-orm';
import { AppError } from '@/lib/error-handling';
import { User } from '@supabase/supabase-js';

export interface AuthenticatedAppContext {
    supabaseUser: User;
    dbUser: {
        id: number;
        name: string;
        email: string;
        credits: number | null;
        supabase_id: string | null;
    };
}

/**
 * Checks if an error represents a PostgreSQL unique constraint violation (code 23505).
 * Inspects structured error code, Postgres error properties, and message indicators.
 */
function isUniqueConstraintError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const errorObj = err as Record<string, any>;
    if (errorObj.code === '23505') return true;
    if (errorObj.cause && typeof errorObj.cause === 'object' && (errorObj.cause as any).code === '23505') return true;
    if (typeof errorObj.message === 'string' && errorObj.message.includes('duplicate key')) return true;
    return false;
}

/**
 * Authenticates the incoming request using supabase.auth.getUser().
 * If authenticated, looks up the corresponding Neon application user.
 * 
 * Invariants:
 * 1. Never overwrites an existing non-null supabase_id.
 * 2. Never transfers an account based solely on email if already bound.
 * 3. Atomic and concurrency-safe: racing requests resolve to the same user without 409.
 * 4. Requires confirmed email.
 * 5. Uses structured PostgreSQL 23505 error checking.
 */
export async function requireAuthUser(): Promise<AuthenticatedAppContext> {
    const supabase = await createServerSupabaseClient();
    const { data: { user }, error } = await supabase.auth.getUser();

    if (error || !user) {
        throw new AppError('Unauthorized: Authentication required', 401);
    }

    const supabaseId = user.id;
    const rawEmail = user.email;

    if (!rawEmail) {
        throw new AppError('Unauthorized: Verified user email required', 401);
    }

    const userEmail = rawEmail.trim().toLowerCase();

    // Require confirmed email before allowing identity binding or access
    const isEmailConfirmed = !!user.confirmed_at || !!user.email_confirmed_at;
    if (!isEmailConfirmed) {
        throw new AppError('Unauthorized: Email confirmation required before accessing account', 403);
    }

    // 1. Primary lookup by supabase_id (Fast path for bound users)
    const existingBySupabaseId = await db.select()
        .from(usersTable)
        .where(eq(usersTable.supabase_id, supabaseId));

    if (existingBySupabaseId && existingBySupabaseId.length > 0) {
        const dbUser = existingBySupabaseId[0];

        // Security check: Verify the database email matches the authenticated Supabase email
        if (dbUser.email.trim().toLowerCase() !== userEmail) {
            console.error('Security conflict: Account credentials mismatch');
            throw new AppError('Identity conflict: Account credentials mismatch', 409);
        }

        return {
            supabaseUser: user,
            dbUser
        };
    }

    // 2. Legacy identity binding step: Check if user exists by email (case-insensitive and trimmed)
    const existingByEmail = await db.select()
        .from(usersTable)
        .where(sql`LOWER(TRIM(${usersTable.email})) = ${userEmail}`);

    if (existingByEmail && existingByEmail.length > 0) {
        const candidate = existingByEmail[0];

        // Security requirement: NEVER overwrite an existing non-null supabase_id
        if (candidate.supabase_id && candidate.supabase_id !== supabaseId) {
            console.error('Security conflict: Email already bound to another account');
            throw new AppError('Identity conflict: This email is bound to another account', 409);
        }

        try {
            // Atomic one-time binding for unbound legacy users (supabase_id IS NULL)
            const updated = await db.update(usersTable)
                .set({ supabase_id: supabaseId })
                .where(
                    and(
                        eq(usersTable.id, candidate.id),
                        isNull(usersTable.supabase_id)
                    )
                )
                .returning();

            if (updated && updated.length > 0) {
                return {
                    supabaseUser: user,
                    dbUser: updated[0]
                };
            }

            // If update returned empty, another concurrent request bound it — re-fetch and validate
            const recheck = await db.select().from(usersTable).where(eq(usersTable.id, candidate.id));
            if (recheck[0]?.supabase_id === supabaseId && recheck[0]?.email.trim().toLowerCase() === userEmail) {
                return { supabaseUser: user, dbUser: recheck[0] };
            }

            throw new AppError('Identity conflict: This email is bound to another account', 409);
        } catch (bindErr: unknown) {
            if (bindErr instanceof AppError) throw bindErr;

            // If atomic update threw a unique constraint error (e.g. 23505 on supabase_id)
            if (isUniqueConstraintError(bindErr)) {
                // Re-fetch by supabase_id to check if it was assigned elsewhere
                const boundElsewhere = await db.select()
                    .from(usersTable)
                    .where(eq(usersTable.supabase_id, supabaseId));

                if (boundElsewhere && boundElsewhere.length > 0) {
                    const matched = boundElsewhere[0];
                    if (matched.email.trim().toLowerCase() === userEmail) {
                        return { supabaseUser: user, dbUser: matched };
                    }
                }
                throw new AppError('Identity conflict: This account is already bound elsewhere', 409);
            }
            throw bindErr;
        }
    }

    // 3. New user creation with concurrency protection
    const userName = (user.user_metadata?.full_name as string) || 
                     (user.user_metadata?.name as string) || 
                     userEmail.split('@')[0];

    try {
        // Atomic insert: DO NOTHING on email conflict so concurrent requests do not throw unhandled error
        const inserted = await db.insert(usersTable)
            .values({
                name: userName,
                email: userEmail,
                credits: 3,
                supabase_id: supabaseId
            })
            .onConflictDoNothing({ target: usersTable.email })
            .returning();

        if (inserted && inserted.length > 0) {
            return {
                supabaseUser: user,
                dbUser: inserted[0]
            };
        }

        // If insert returned empty, a concurrent request inserted the record.
        // Fetch the winner and verify identity ownership:
        const winner = await db.select().from(usersTable).where(eq(usersTable.email, userEmail));
        if (winner && winner.length > 0) {
            const foundUser = winner[0];
            if (foundUser.supabase_id === supabaseId && foundUser.email.trim().toLowerCase() === userEmail) {
                return {
                    supabaseUser: user,
                    dbUser: foundUser
                };
            }
        }

        throw new AppError('Identity conflict: This email is bound to another account', 409);
    } catch (insertErr: unknown) {
        if (insertErr instanceof AppError) throw insertErr;

        // Structured PostgreSQL 23505 error checking during insertion
        if (isUniqueConstraintError(insertErr)) {
            // Check if record exists by supabase_id
            const existingByUuid = await db.select()
                .from(usersTable)
                .where(eq(usersTable.supabase_id, supabaseId));

            if (existingByUuid && existingByUuid.length > 0) {
                const matched = existingByUuid[0];
                if (matched.email.trim().toLowerCase() === userEmail) {
                    return { supabaseUser: user, dbUser: matched };
                }
                // Email differs: reject
                throw new AppError('Identity conflict: Supabase identity already bound to another email', 409);
            }

            // Check if record exists by email
            const existingByMail = await db.select()
                .from(usersTable)
                .where(eq(usersTable.email, userEmail));

            if (existingByMail && existingByMail.length > 0) {
                const matched = existingByMail[0];
                if (matched.supabase_id === supabaseId) {
                    return { supabaseUser: user, dbUser: matched };
                }
            }

            throw new AppError('Identity conflict: Unique constraint violation during account resolution', 409);
        }

        throw insertErr;
    }
}
