import { describe, it, expect, vi } from 'vitest';

describe('UIFlow M0.6 Identity, Authentication & Ownership Isolation Tests', () => {

    describe('1. Unauthenticated API access enforcement', () => {
        it('should throw 401 Unauthorized when supabase.auth.getUser() returns null session', async () => {
            const mockGetServerClient = vi.fn().mockResolvedValue({
                auth: {
                    getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: new Error('Session not found') })
                }
            });

            vi.doMock('@/lib/supabase/server', () => ({
                createClient: mockGetServerClient
            }));

            const { requireAuthUser } = await import('@/lib/auth');
            await expect(requireAuthUser()).rejects.toThrow('Unauthorized: Authentication required');
        });
    });

    describe('2. Existing user one-time identity migration', () => {
        it('should bind supabase_id to existing user matching email without creating duplicate', async () => {
            const mockSupabaseUser = {
                id: '11111111-2222-3333-4444-555555555555',
                email: 'darshankarthik05@gmail.com',
                confirmed_at: '2026-11-04T00:00:00Z',
                user_metadata: { full_name: 'Darshan Karthikeya' }
            };

            const existingDbUser = {
                id: 1,
                name: 'Darshan Karthikeya',
                email: 'darshankarthik05@gmail.com',
                credits: 0,
                supabase_id: null
            };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn()
                            .mockResolvedValueOnce([]) // 1. lookup by supabase_id -> not found
                            .mockResolvedValueOnce([existingDbUser]) // 2. lookup by email -> found unbound candidate
                    })
                }),
                update: vi.fn().mockReturnValue({
                    set: vi.fn().mockReturnValue({
                        where: vi.fn().mockReturnValue({
                            returning: vi.fn().mockResolvedValue([{ ...existingDbUser, supabase_id: mockSupabaseUser.id }])
                        })
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: {
                        getUser: vi.fn().mockResolvedValue({ data: { user: mockSupabaseUser }, error: null })
                    }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            const result = await requireAuthUser();

            expect(result.dbUser.id).toBe(1);
            expect(result.dbUser.supabase_id).toBe(mockSupabaseUser.id);
            expect(mockDb.update).toHaveBeenCalled();
        });

        it('should abort with 409 Conflict if candidate email is already bound to a different supabase_id', async () => {
            const mockSupabaseUser = {
                id: '99999999-9999-9999-9999-999999999999',
                email: 'darshankarthik05@gmail.com',
                confirmed_at: '2026-11-04T00:00:00Z'
            };

            const alreadyBoundDbUser = {
                id: 1,
                name: 'Darshan Karthikeya',
                email: 'darshankarthik05@gmail.com',
                credits: 0,
                supabase_id: '11111111-2222-3333-4444-555555555555' // bound to someone else
            };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn()
                            .mockResolvedValueOnce([]) // by supabase_id -> not found
                            .mockResolvedValueOnce([alreadyBoundDbUser]) // by email -> found conflicting row
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: {
                        getUser: vi.fn().mockResolvedValue({ data: { user: mockSupabaseUser }, error: null })
                    }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            await expect(requireAuthUser()).rejects.toThrow('Identity conflict: This email is bound to another account');
        });
    });

    describe('3. Concurrency & Identity Security Regression Test Suite', () => {

        it('1. Existing matching identity: should return user if supabase_id and normalized email match', async () => {
            const mockUser = {
                id: 'uuid-100',
                email: 'User@Example.COM',
                confirmed_at: '2026-11-04T00:00:00Z',
                user_metadata: { full_name: 'Verified User' }
            };
            const existingDbUser = {
                id: 10,
                name: 'Verified User',
                email: 'user@example.com',
                credits: 5,
                supabase_id: 'uuid-100'
            };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn().mockResolvedValueOnce([existingDbUser])
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            const result = await requireAuthUser();

            expect(result.dbUser.id).toBe(10);
            expect(result.dbUser.email).toBe('user@example.com');
            expect(result.dbUser.supabase_id).toBe('uuid-100');
            expect(result.dbUser.credits).toBe(5);
        });

        it('2. Existing email with mismatched UUID: should reject with 409 and not overwrite identity', async () => {
            const mockUser = {
                id: 'uuid-new-attacker',
                email: 'victim@example.com',
                confirmed_at: '2026-11-04T00:00:00Z'
            };
            const victimDbUser = {
                id: 20,
                name: 'Victim',
                email: 'victim@example.com',
                credits: 10,
                supabase_id: 'uuid-original-owner'
            };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn()
                            .mockResolvedValueOnce([]) // 1. lookup by supabase_id -> not found
                            .mockResolvedValueOnce([victimDbUser]) // 2. lookup by email -> found existing bound user
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            await expect(requireAuthUser()).rejects.toThrow('Identity conflict: This email is bound to another account');
        });

        it('3. Unbound legacy user binding: safely binds when supabase_id IS NULL and email confirmed', async () => {
            const mockUser = {
                id: 'uuid-legacy-new',
                email: 'legacy@example.com',
                confirmed_at: '2026-11-04T00:00:00Z',
                user_metadata: { full_name: 'Legacy Person' }
            };
            const legacyDbUser = {
                id: 30,
                name: 'Legacy Person',
                email: 'legacy@example.com',
                credits: 7,
                supabase_id: null
            };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn()
                            .mockResolvedValueOnce([]) // by supabase_id -> not found
                            .mockResolvedValueOnce([legacyDbUser]) // by email -> found unbound
                    })
                }),
                update: vi.fn().mockReturnValue({
                    set: vi.fn().mockReturnValue({
                        where: vi.fn().mockReturnValue({
                            returning: vi.fn().mockResolvedValue([{ ...legacyDbUser, supabase_id: 'uuid-legacy-new' }])
                        })
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            const result = await requireAuthUser();

            expect(result.dbUser.id).toBe(30);
            expect(result.dbUser.supabase_id).toBe('uuid-legacy-new');
            expect(result.dbUser.credits).toBe(7);
        });

        it('4. Two simultaneous first-login requests: winner is returned without duplicate key failure', async () => {
            const mockUser = {
                id: 'uuid-concurrent-1',
                email: 'concurrent@example.com',
                confirmed_at: '2026-11-04T00:00:00Z',
                user_metadata: { full_name: 'Concurrent User' }
            };
            const insertedDbUser = {
                id: 40,
                name: 'Concurrent User',
                email: 'concurrent@example.com',
                credits: 3,
                supabase_id: 'uuid-concurrent-1'
            };

            // Request 2 loses insert race (returns empty due to onConflictDoNothing),
            // then fetches the winner and validates matching supabase_id and email
            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn()
                            .mockResolvedValueOnce([]) // 1. lookup by supabase_id
                            .mockResolvedValueOnce([]) // 2. lookup by email
                            .mockResolvedValueOnce([insertedDbUser]) // 3. fetch winner after race
                    })
                }),
                insert: vi.fn().mockReturnValue({
                    values: vi.fn().mockReturnValue({
                        onConflictDoNothing: vi.fn().mockReturnValue({
                            returning: vi.fn().mockResolvedValue([]) // returns [] because another request inserted first
                        })
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            const result = await requireAuthUser();

            expect(result.dbUser.id).toBe(40);
            expect(result.dbUser.supabase_id).toBe('uuid-concurrent-1');
            expect(result.dbUser.email).toBe('concurrent@example.com');
        });

        it('5. Two different identities competing for same email: second identity rejected with 409', async () => {
            const mockUser = {
                id: 'uuid-intruder-2',
                email: 'shared@example.com',
                confirmed_at: '2026-11-04T00:00:00Z'
            };
            const existingBoundDbUser = {
                id: 50,
                name: 'Legit User',
                email: 'shared@example.com',
                credits: 3,
                supabase_id: 'uuid-first-winner'
            };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn()
                            .mockResolvedValueOnce([]) // 1. lookup by supabase_id
                            .mockResolvedValueOnce([existingBoundDbUser]) // 2. lookup by email finds existingBoundDbUser
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            await expect(requireAuthUser()).rejects.toThrow('Identity conflict: This email is bound to another account');
        });

        it('6. One identity competing for multiple database accounts: rejected with 409 when email mismatches', async () => {
            const mockUser = {
                id: 'uuid-fixed',
                email: 'attacker-changed-email@example.com',
                confirmed_at: '2026-11-04T00:00:00Z'
            };
            const existingDbUser = {
                id: 60,
                name: 'Original Account',
                email: 'original-email@example.com',
                credits: 3,
                supabase_id: 'uuid-fixed' // Bound to uuid-fixed, but under a different email in DB!
            };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn().mockResolvedValueOnce([existingDbUser])
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            await expect(requireAuthUser()).rejects.toThrow('Identity conflict: Account credentials mismatch');
        });

        it('7. Duplicate UUID during insertion: safely recovers if matching user was created concurrently', async () => {
            const mockUser = {
                id: 'uuid-race-uuid',
                email: 'race@example.com',
                confirmed_at: '2026-11-04T00:00:00Z',
                user_metadata: { full_name: 'Race User' }
            };
            const recoveredDbUser = {
                id: 70,
                name: 'Race User',
                email: 'race@example.com',
                credits: 3,
                supabase_id: 'uuid-race-uuid'
            };

            const postgres23505Error = new Error('duplicate key value violates unique constraint "users_supabase_id_key"');
            (postgres23505Error as any).code = '23505';

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn()
                            .mockResolvedValueOnce([]) // 1. lookup by supabase_id
                            .mockResolvedValueOnce([]) // 2. lookup by email
                            .mockResolvedValueOnce([recoveredDbUser]) // 3. recovery query by supabase_id
                    })
                }),
                insert: vi.fn().mockReturnValue({
                    values: vi.fn().mockReturnValue({
                        onConflictDoNothing: vi.fn().mockReturnValue({
                            returning: vi.fn().mockRejectedValue(postgres23505Error)
                        })
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            const result = await requireAuthUser();

            expect(result.dbUser.id).toBe(70);
            expect(result.dbUser.supabase_id).toBe('uuid-race-uuid');
        });

        it('8. Duplicate UUID during legacy binding: re-checks and rejects if UUID belongs to another account', async () => {
            const mockUser = {
                id: 'uuid-taken-by-other',
                email: 'legacy-target@example.com',
                confirmed_at: '2026-11-04T00:00:00Z'
            };
            const legacyCandidate = {
                id: 80,
                name: 'Legacy Target',
                email: 'legacy-target@example.com',
                credits: 3,
                supabase_id: null
            };
            const otherOwner = {
                id: 85,
                name: 'Other Owner',
                email: 'completely-different@example.com',
                credits: 10,
                supabase_id: 'uuid-taken-by-other'
            };

            const bindUniqueError = new Error('duplicate key value violates unique constraint "users_supabase_id_key"');
            (bindUniqueError as any).code = '23505';

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn()
                            .mockResolvedValueOnce([]) // 1. by supabase_id
                            .mockResolvedValueOnce([legacyCandidate]) // 2. by email
                            .mockResolvedValueOnce([otherOwner]) // 3. check bound elsewhere by supabase_id
                    })
                }),
                update: vi.fn().mockReturnValue({
                    set: vi.fn().mockReturnValue({
                        where: vi.fn().mockReturnValue({
                            returning: vi.fn().mockRejectedValue(bindUniqueError)
                        })
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            await expect(requireAuthUser()).rejects.toThrow('Identity conflict: This account is already bound elsewhere');
        });

        it('9. Email mismatch during duplicate-key recovery: rejects with 409', async () => {
            const mockUser = {
                id: 'uuid-duplicate-test',
                email: 'intruder-email@example.com',
                confirmed_at: '2026-11-04T00:00:00Z',
                user_metadata: { full_name: 'Intruder' }
            };
            const existingDbWithSameUuid = {
                id: 90,
                name: 'Original',
                email: 'victim-email@example.com',
                credits: 3,
                supabase_id: 'uuid-duplicate-test'
            };

            const pgError = new Error('duplicate key value violates unique constraint');
            (pgError as any).code = '23505';

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn()
                            .mockResolvedValueOnce([]) // 1. lookup by supabase_id
                            .mockResolvedValueOnce([]) // 2. lookup by email
                            .mockResolvedValueOnce([existingDbWithSameUuid]) // 3. recovery query by supabase_id
                    })
                }),
                insert: vi.fn().mockReturnValue({
                    values: vi.fn().mockReturnValue({
                        onConflictDoNothing: vi.fn().mockReturnValue({
                            returning: vi.fn().mockRejectedValue(pgError)
                        })
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            await expect(requireAuthUser()).rejects.toThrow('Identity conflict: Supabase identity already bound to another email');
        });

        it('10. Unverified email rejection: throws 403 Forbidden', async () => {
            const mockUserUnverified = {
                id: 'uuid-unverified',
                email: 'unconfirmed@example.com',
                confirmed_at: null,
                email_confirmed_at: null
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUserUnverified }, error: null }) }
                })
            }));

            const { requireAuthUser } = await import('@/lib/auth');
            await expect(requireAuthUser()).rejects.toThrow('Unauthorized: Email confirmation required before accessing account');
        });

        it('11. Credits preservation: existing user credits remain strictly unchanged', async () => {
            const mockUser = {
                id: 'uuid-credit-user',
                email: 'credit@example.com',
                confirmed_at: '2026-11-04T00:00:00Z'
            };
            const existingDbUser = {
                id: 110,
                name: 'Credit Holder',
                email: 'credit@example.com',
                credits: 42, // Non-default credits
                supabase_id: 'uuid-credit-user'
            };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn().mockResolvedValueOnce([existingDbUser])
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            const result = await requireAuthUser();

            expect(result.dbUser.credits).toBe(42);
        });

        it('12. Existing mixed-case email with supabase_id IS NULL: safely binds via LOWER(TRIM()) match', async () => {
            const mockUser = {
                id: 'uuid-case-test',
                email: 'caseuser@example.com',
                confirmed_at: '2026-11-04T00:00:00Z',
                user_metadata: { full_name: 'Mixed Case User' }
            };
            const mixedCaseDbUser = {
                id: 130,
                name: 'Mixed Case User',
                email: 'CaseUser@Example.COM',
                credits: 5,
                supabase_id: null
            };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn()
                            .mockResolvedValueOnce([]) // 1. lookup by supabase_id -> not found
                            .mockResolvedValueOnce([mixedCaseDbUser]) // 2. lookup by LOWER(TRIM(email)) -> found
                    })
                }),
                update: vi.fn().mockReturnValue({
                    set: vi.fn().mockReturnValue({
                        where: vi.fn().mockReturnValue({
                            returning: vi.fn().mockResolvedValue([{ ...mixedCaseDbUser, supabase_id: 'uuid-case-test' }])
                        })
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            const result = await requireAuthUser();

            expect(result.dbUser.id).toBe(130);
            expect(result.dbUser.supabase_id).toBe('uuid-case-test');
            expect(result.dbUser.credits).toBe(5);
        });

        it('13. Existing whitespace-padded email with supabase_id IS NULL: safely binds via LOWER(TRIM()) match', async () => {
            const mockUser = {
                id: 'uuid-padded-test',
                email: 'padded@example.com',
                confirmed_at: '2026-11-04T00:00:00Z',
                user_metadata: { full_name: 'Padded User' }
            };
            const paddedDbUser = {
                id: 140,
                name: 'Padded User',
                email: '  padded@example.com  ',
                credits: 8,
                supabase_id: null
            };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn()
                            .mockResolvedValueOnce([]) // 1. lookup by supabase_id -> not found
                            .mockResolvedValueOnce([paddedDbUser]) // 2. lookup by LOWER(TRIM(email)) -> found
                    })
                }),
                update: vi.fn().mockReturnValue({
                    set: vi.fn().mockReturnValue({
                        where: vi.fn().mockReturnValue({
                            returning: vi.fn().mockResolvedValue([{ ...paddedDbUser, supabase_id: 'uuid-padded-test' }])
                        })
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            const result = await requireAuthUser();

            expect(result.dbUser.id).toBe(140);
            expect(result.dbUser.supabase_id).toBe('uuid-padded-test');
            expect(result.dbUser.credits).toBe(8);
        });

        it('14. Conflicting non-null Supabase UUID on normalized email match must still return 409', async () => {
            const mockUser = {
                id: 'uuid-attacker-on-padded',
                email: 'target@example.com',
                confirmed_at: '2026-11-04T00:00:00Z'
            };
            const alreadyBoundMixedCaseUser = {
                id: 150,
                name: 'Target Owner',
                email: '  Target@Example.COM  ',
                credits: 10,
                supabase_id: 'uuid-legit-owner'
            };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn()
                            .mockResolvedValueOnce([]) // 1. lookup by supabase_id -> not found
                            .mockResolvedValueOnce([alreadyBoundMixedCaseUser]) // 2. lookup by LOWER(TRIM(email)) finds bound user
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/supabase/server', () => ({
                createClient: vi.fn().mockResolvedValue({
                    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser }, error: null }) }
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { requireAuthUser } = await import('@/lib/auth');
            await expect(requireAuthUser()).rejects.toThrow('Identity conflict: This email is bound to another account');
        });
    });

    describe('4. Cross-user project access denial and ownership', () => {
        it('should strictly query wireframes by authenticated user_id, preventing cross-user leakage', async () => {
            const callerDbUser = { id: 42, email: 'attacker@example.com', supabase_id: 'attacker-uuid', credits: 0, name: 'Attacker' };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn().mockResolvedValue([])
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/auth', () => ({
                requireAuthUser: vi.fn().mockResolvedValue({
                    supabaseUser: { id: 'attacker-uuid', email: 'attacker@example.com' },
                    dbUser: callerDbUser
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { GET } = await import('@/app/api/wireframe-to-code/route');
            const req = new Request('http://localhost:3000/api/wireframe-to-code?uid=victim-project-uid');
            const response = await GET(req);
            const json = await response.json();

            expect(response.status).toBe(404);
            expect(json.error).toContain('Wireframe not found or access denied');
        });

        it('should prevent unauthorized code export for wireframes owned by other users', async () => {
            const callerDbUser = { id: 42, email: 'attacker@example.com', supabase_id: 'attacker-uuid', credits: 0, name: 'Attacker' };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn().mockResolvedValue([]) // No matching project for this user_id
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/auth', () => ({
                requireAuthUser: vi.fn().mockResolvedValue({
                    supabaseUser: { id: 'attacker-uuid', email: 'attacker@example.com' },
                    dbUser: callerDbUser
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { GET } = await import('@/app/api/export-code/route');
            const req = new Request('http://localhost:3000/api/export-code?uid=foreign-uid');
            const response = await GET(req as any);
            const json = await response.json();

            expect(response.status).toBe(404);
            expect(json.error).toContain('Code not found for this wireframe or access denied');
        });

        it('12. Wireframe ownership preservation: user_id references remain strictly linked', async () => {
            const callerDbUser = { id: 120, email: 'designer@example.com', supabase_id: 'uuid-designer', credits: 10, name: 'Designer' };
            const ownedWireframe = {
                id: 1,
                uid: 'project-alpha',
                description: 'Dashboard wireframe',
                imageUrl: 'https://img.com/1.png',
                model: 'openrouter/free',
                code: { html: '<div>Code</div>' },
                createdBy: 'designer@example.com',
                user_id: 120
            };

            const mockDb = {
                select: vi.fn().mockReturnValue({
                    from: vi.fn().mockReturnValue({
                        where: vi.fn().mockReturnValue({
                            orderBy: vi.fn().mockResolvedValue([ownedWireframe])
                        })
                    })
                })
            };

            vi.resetModules();
            vi.doMock('@/lib/auth', () => ({
                requireAuthUser: vi.fn().mockResolvedValue({
                    supabaseUser: { id: 'uuid-designer', email: 'designer@example.com' },
                    dbUser: callerDbUser
                })
            }));
            vi.doMock('@/configs/db', () => ({ db: mockDb }));

            const { GET } = await import('@/app/api/wireframe-to-code/route');
            const req = new Request('http://localhost:3000/api/wireframe-to-code');
            const response = await GET(req);
            const json = await response.json();

            expect(response.status).toBe(200);
            expect(json.data).toHaveLength(1);
            expect(json.data[0].user_id).toBe(120);
            expect(json.data[0].uid).toBe('project-alpha');
        });
    });

    describe('5. Secure image upload & signed URL generation', () => {
        it('should reject file upload when magic bytes do not match declared PNG MIME type', async () => {
            vi.resetModules();
            vi.doMock('@/lib/auth', () => ({
                requireAuthUser: vi.fn().mockResolvedValue({
                    supabaseUser: { id: 'user-uuid-123' },
                    dbUser: { id: 1 }
                })
            }));

            const { POST } = await import('@/app/api/upload-image/route');
            
            // Craft an invalid file that claims to be image/png but has ASCII bytes
            const fakeFile = new File(['NOT_A_PNG_FILE_HEADER'], 'test.png', { type: 'image/png' });
            const formData = new FormData();
            formData.append('file', fakeFile);

            const req = new Request('http://localhost:3000/api/upload-image', {
                method: 'POST',
                body: formData
            });

            const response = await POST(req as any);
            const json = await response.json();

            expect(response.status).toBe(400);
            expect(json.error).toContain('File content does not match reported image format');
        });

        it('should reject signed URL request if requested path is outside caller user UUID folder', async () => {
            vi.resetModules();
            vi.doMock('@/lib/auth', () => ({
                requireAuthUser: vi.fn().mockResolvedValue({
                    supabaseUser: { id: 'user-uuid-123' },
                    dbUser: { id: 1 }
                })
            }));

            const { GET } = await import('@/app/api/storage-signed-url/route');
            const req = new Request('http://localhost:3000/api/storage-signed-url?path=victim-uuid-456/wireframe.png');
            const response = await GET(req as any);
            const json = await response.json();

            expect(response.status).toBe(403);
            expect(json.error).toContain('Cannot generate signed URL for another user\'s file');
        });
    });
});
