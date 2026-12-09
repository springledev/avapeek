<?php

use App\Models\Child;
use App\Models\ChildUser;
use App\Models\EncryptionKey;
use App\Models\User;
use App\Models\WebAuthnCredential;
use App\Services\Demo\DemoDataService;
use Database\Factories\UserFactory;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Facades\Route;
use Illuminate\Support\Str;

const RECOVERY_VERIFIER = 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00';

const RECOVERY_MISMATCH = 'That recovery key doesn\'t match this account.';

/**
 * @param  array<string, mixed>  $attributes
 */
function userWithRecoveryKey(array $attributes = []): User
{
    return User::factory()->create([
        'recovery_verifier_hash' => Hash::make(RECOVERY_VERIFIER),
        'recovery_wrapped_private_key' => 'recovery-wrapped-private',
        'recovery_key_created_at' => now(),
        ...$attributes,
    ]);
}

/**
 * Give the user membership of a new album and a key row of the given kind.
 */
function albumKeyFor(User $user, string $wrapType = EncryptionKey::WRAP_KEK, ?string $recoveryDek = null, string $role = 'owner'): EncryptionKey
{
    $child = Child::factory()->create(['created_by' => $user->id]);
    ChildUser::create(['child_id' => $child->id, 'user_id' => $user->id, 'role' => $role]);

    return EncryptionKey::create([
        'child_id' => $child->id,
        'user_id' => $user->id,
        'encrypted_dek' => 'dek-'.$child->id,
        'wrap_type' => $wrapType,
        'key_version' => 1,
        'recovery_dek' => $recoveryDek,
    ]);
}

/**
 * @param  array<int, array{child_id: int, key_version: int, encrypted_dek: string}>  $keys
 * @return array<string, mixed>
 */
function recoveryCompletePayload(User $user, array $keys, string $verifier = RECOVERY_VERIFIER): array
{
    return [
        'email' => $user->email,
        'recovery_verifier' => $verifier,
        'master_key_salt' => str_repeat('d', 64),
        'auth_hash' => str_repeat('e', 64),
        'encrypted_private_key' => 'new-kek-wrapped-private',
        'encryption_keys' => $keys,
    ];
}

/**
 * Create a reset link the way the command does and return the plain token.
 */
function resetTokenFor(User $user, ?DateTimeInterface $createdAt = null): string
{
    $token = Str::random(64);
    DB::table('password_reset_tokens')->updateOrInsert(
        ['email' => $user->email],
        ['token' => hash('sha256', $token), 'created_at' => $createdAt ?? now()],
    );

    return $token;
}

/**
 * @return array<string, string>
 */
function resetCompletePayload(string $token): array
{
    return [
        'token' => $token,
        'master_key_salt' => str_repeat('f', 64),
        'auth_hash' => str_repeat('9', 64),
        'public_key' => 'brand-new-public',
        'encrypted_private_key' => 'brand-new-private',
    ];
}

describe('PUT /api/user/recovery-key', function () {
    it('saves a hash of the verifier and the wrapped private key', function () {
        $user = User::factory()->create();

        $response = $this->actingAs($user, 'sanctum')
            ->putJson('/api/user/recovery-key', [
                'current_auth_hash' => UserFactory::AUTH_HASH,
                'recovery_verifier' => RECOVERY_VERIFIER,
                'recovery_wrapped_private_key' => 'recovery-wrapped-private',
            ])
            ->assertOk()
            ->assertJsonPath('user.has_recovery_key', true)
            ->assertJsonMissingPath('user.recovery_verifier_hash')
            ->assertJsonMissingPath('user.recovery_wrapped_private_key');

        expect($response->json('user.recovery_key_created_at'))->toBeString();
        expect($response->getContent())->not->toContain('recovery-wrapped-private');

        $fresh = $user->fresh();
        expect(Hash::check(RECOVERY_VERIFIER, $fresh->recovery_verifier_hash))->toBeTrue();
        expect($fresh->recovery_wrapped_private_key)->toBe('recovery-wrapped-private');
    });

    it('replaces an older recovery key', function () {
        $user = userWithRecoveryKey();
        $newVerifier = str_repeat('1', 64);

        $this->actingAs($user, 'sanctum')
            ->putJson('/api/user/recovery-key', [
                'current_auth_hash' => UserFactory::AUTH_HASH,
                'recovery_verifier' => $newVerifier,
                'recovery_wrapped_private_key' => 'replacement',
            ])
            ->assertOk();

        $fresh = $user->fresh();
        expect(Hash::check($newVerifier, $fresh->recovery_verifier_hash))->toBeTrue();
        expect(Hash::check(RECOVERY_VERIFIER, $fresh->recovery_verifier_hash))->toBeFalse();
        expect($fresh->recovery_wrapped_private_key)->toBe('replacement');
    });

    it('needs the password proof', function () {
        $user = User::factory()->create();

        $this->actingAs($user, 'sanctum')
            ->putJson('/api/user/recovery-key', [
                'current_auth_hash' => str_repeat('0', 64),
                'recovery_verifier' => RECOVERY_VERIFIER,
                'recovery_wrapped_private_key' => 'recovery-wrapped-private',
            ])
            ->assertStatus(422)
            ->assertJsonValidationErrors(['current_auth_hash']);

        expect($user->fresh()->recovery_verifier_hash)->toBeNull();
    });

    it('rejects a malformed verifier', function () {
        $this->actingAs(User::factory()->create(), 'sanctum')
            ->putJson('/api/user/recovery-key', [
                'current_auth_hash' => UserFactory::AUTH_HASH,
                'recovery_verifier' => strtoupper(RECOVERY_VERIFIER),
                'recovery_wrapped_private_key' => 'recovery-wrapped-private',
            ])
            ->assertStatus(422)
            ->assertJsonValidationErrors(['recovery_verifier']);
    });

    it('needs a key pair', function () {
        $user = User::factory()->create(['encrypted_private_key' => null]);

        $this->actingAs($user, 'sanctum')
            ->putJson('/api/user/recovery-key', [
                'current_auth_hash' => UserFactory::AUTH_HASH,
                'recovery_verifier' => RECOVERY_VERIFIER,
                'recovery_wrapped_private_key' => 'recovery-wrapped-private',
            ])
            ->assertStatus(422);

        expect($user->fresh()->recovery_verifier_hash)->toBeNull();
    });

    it('is rate limited with the password-confirm limiter', function () {
        $route = Route::getRoutes()->match(request()->create('/api/user/recovery-key', 'PUT'));

        expect($route->gatherMiddleware())->toContain('throttle:password-confirm');
    });
});

describe('DELETE /api/user/recovery-key', function () {
    it('clears the recovery key but keeps recovery copies', function () {
        $user = userWithRecoveryKey();
        $key = albumKeyFor($user, recoveryDek: 'copy');

        $this->actingAs($user, 'sanctum')
            ->deleteJson('/api/user/recovery-key', ['current_auth_hash' => UserFactory::AUTH_HASH])
            ->assertOk()
            ->assertJsonPath('user.has_recovery_key', false)
            ->assertJsonPath('user.recovery_key_created_at', null);

        $fresh = $user->fresh();
        expect($fresh->recovery_verifier_hash)->toBeNull();
        expect($fresh->recovery_wrapped_private_key)->toBeNull();
        expect($fresh->recovery_key_created_at)->toBeNull();
        expect($key->fresh()->recovery_dek)->toBe('copy');
    });

    it('needs the password proof', function () {
        $user = userWithRecoveryKey();

        $this->actingAs($user, 'sanctum')
            ->deleteJson('/api/user/recovery-key', ['current_auth_hash' => str_repeat('0', 64)])
            ->assertStatus(422)
            ->assertJsonValidationErrors(['current_auth_hash']);

        expect($user->fresh()->recovery_verifier_hash)->not->toBeNull();
    });
});

describe('authenticated responses', function () {
    it('never contain the recovery secrets on login', function () {
        $user = userWithRecoveryKey();
        albumKeyFor($user, recoveryDek: 'secret-recovery-copy');

        $response = $this->postJson('/api/auth/login', ['email' => $user->email, 'auth_hash' => UserFactory::AUTH_HASH])
            ->assertOk()
            ->assertJsonPath('user.has_recovery_key', true)
            ->assertJsonPath('encryption_keys.0.has_recovery_copy', true)
            ->assertJsonMissingPath('encryption_keys.0.recovery_dek');

        $body = $response->getContent();
        expect($body)->not->toContain('recovery_verifier_hash')
            ->not->toContain('recovery-wrapped-private')
            ->not->toContain('secret-recovery-copy')
            ->not->toContain($user->recovery_verifier_hash);
    });

    it('never contain the recovery secrets on profile update or key listing', function () {
        $user = userWithRecoveryKey();
        albumKeyFor($user);

        $profile = $this->actingAs($user, 'sanctum')
            ->putJson('/api/user/profile', ['display_name' => 'Renamed'])
            ->assertOk()
            ->assertJsonPath('user.has_recovery_key', true);
        expect($profile->getContent())->not->toContain('recovery-wrapped-private')
            ->not->toContain('recovery_verifier_hash');

        $this->actingAs($user, 'sanctum')
            ->getJson('/api/encryption-keys')
            ->assertOk()
            ->assertJsonPath('data.0.has_recovery_copy', false)
            ->assertJsonMissingPath('data.0.recovery_dek');
    });

    it('hides the recovery columns when the model is serialized', function () {
        $array = userWithRecoveryKey()->toArray();

        expect($array)->not->toHaveKey('recovery_verifier_hash')
            ->not->toHaveKey('recovery_wrapped_private_key');
    });
});

describe('PUT /api/encryption-keys/recovery-copies', function () {
    it('adds copies to own kek rows only', function () {
        $user = User::factory()->create();
        $kek = albumKeyFor($user);
        $shared = albumKeyFor($user, EncryptionKey::WRAP_PUBLIC_KEY);

        $this->actingAs($user, 'sanctum')
            ->putJson('/api/encryption-keys/recovery-copies', ['keys' => [
                ['child_id' => $kek->child_id, 'key_version' => 1, 'recovery_dek' => 'copy-1'],
                ['child_id' => $shared->child_id, 'key_version' => 1, 'recovery_dek' => 'copy-2'],
                ['child_id' => 999999, 'key_version' => 1, 'recovery_dek' => 'copy-3'],
            ]])
            ->assertOk()
            ->assertExactJson(['data' => ['updated' => 1]]);

        expect($kek->fresh()->recovery_dek)->toBe('copy-1');
        expect($shared->fresh()->recovery_dek)->toBeNull();
    });

    it('never overwrites an existing copy', function () {
        $user = User::factory()->create();
        $key = albumKeyFor($user, recoveryDek: 'original');

        $this->actingAs($user, 'sanctum')
            ->putJson('/api/encryption-keys/recovery-copies', ['keys' => [
                ['child_id' => $key->child_id, 'key_version' => 1, 'recovery_dek' => 'garbage'],
            ]])
            ->assertOk()
            ->assertJsonPath('data.updated', 0);

        expect($key->fresh()->recovery_dek)->toBe('original');
    });

    it('does not touch another user\'s row for the same album (IDOR)', function () {
        $owner = User::factory()->create();
        $ownerKey = albumKeyFor($owner);
        $attacker = User::factory()->create();
        ChildUser::create(['child_id' => $ownerKey->child_id, 'user_id' => $attacker->id, 'role' => 'member']);

        $this->actingAs($attacker, 'sanctum')
            ->putJson('/api/encryption-keys/recovery-copies', ['keys' => [
                ['child_id' => $ownerKey->child_id, 'key_version' => 1, 'recovery_dek' => 'garbage'],
            ]])
            ->assertOk()
            ->assertJsonPath('data.updated', 0);

        expect($ownerKey->fresh()->recovery_dek)->toBeNull();
    });

    it('accepts an empty list and rejects more than 500 items', function () {
        $user = User::factory()->create();

        $this->actingAs($user, 'sanctum')
            ->putJson('/api/encryption-keys/recovery-copies', ['keys' => []])
            ->assertOk()
            ->assertJsonPath('data.updated', 0);

        $tooMany = array_fill(0, 501, ['child_id' => 1, 'key_version' => 1, 'recovery_dek' => 'x']);
        $this->actingAs($user, 'sanctum')
            ->putJson('/api/encryption-keys/recovery-copies', ['keys' => $tooMany])
            ->assertStatus(422)
            ->assertJsonValidationErrors(['keys']);
    });
});

describe('POST /api/encryption-keys with a recovery copy', function () {
    it('stores the optional recovery copy on the new row', function () {
        $user = User::factory()->create();
        $child = Child::factory()->create(['created_by' => $user->id]);
        ChildUser::create(['child_id' => $child->id, 'user_id' => $user->id, 'role' => 'owner']);

        $this->actingAs($user, 'sanctum')
            ->postJson('/api/encryption-keys', ['child_id' => $child->id, 'wrapped_dek' => 'kek-dek', 'recovery_dek' => 'copy'])
            ->assertCreated();

        $this->assertDatabaseHas('encryption_keys', ['user_id' => $user->id, 'child_id' => $child->id, 'recovery_dek' => 'copy']);
    });

    it('still works without one', function () {
        $user = User::factory()->create();
        $child = Child::factory()->create(['created_by' => $user->id]);
        ChildUser::create(['child_id' => $child->id, 'user_id' => $user->id, 'role' => 'owner']);

        $this->actingAs($user, 'sanctum')
            ->postJson('/api/encryption-keys', ['child_id' => $child->id, 'wrapped_dek' => 'kek-dek'])
            ->assertCreated();

        $this->assertDatabaseHas('encryption_keys', ['user_id' => $user->id, 'child_id' => $child->id, 'recovery_dek' => null]);
    });
});

describe('PUT /api/user/keypair', function () {
    it('clears the recovery key and recovery copies', function () {
        $user = userWithRecoveryKey(['encrypted_private_key' => null]);
        $key = albumKeyFor($user, recoveryDek: 'stale-copy');

        $this->actingAs($user, 'sanctum')
            ->putJson('/api/user/keypair', [
                'current_auth_hash' => UserFactory::AUTH_HASH,
                'public_key' => 'new-public',
                'encrypted_private_key' => 'new-private',
            ])
            ->assertOk()
            ->assertJsonPath('user.has_recovery_key', false);

        $fresh = $user->fresh();
        expect($fresh->recovery_verifier_hash)->toBeNull();
        expect($fresh->recovery_wrapped_private_key)->toBeNull();
        expect($fresh->recovery_key_created_at)->toBeNull();
        expect($key->fresh()->recovery_dek)->toBeNull();
    });
});

describe('POST /api/auth/recovery/start', function () {
    it('returns the wrapped private key and only the user\'s own recoverable keys', function () {
        $user = userWithRecoveryKey();
        $copied = albumKeyFor($user, recoveryDek: 'copy-a');
        $shared = albumKeyFor($user, EncryptionKey::WRAP_PUBLIC_KEY);
        $uncopied = albumKeyFor($user);

        $other = User::factory()->create();
        EncryptionKey::create([
            'child_id' => $copied->child_id,
            'user_id' => $other->id,
            'encrypted_dek' => 'other-dek',
            'key_version' => 1,
            'recovery_dek' => 'other-copy',
        ]);

        $response = $this->postJson('/api/auth/recovery/start', ['email' => $user->email, 'recovery_verifier' => RECOVERY_VERIFIER])
            ->assertOk()
            ->assertJsonPath('data.public_key', $user->public_key)
            ->assertJsonPath('data.recovery_wrapped_private_key', 'recovery-wrapped-private')
            ->assertJsonPath('data.missing_child_ids', [$uncopied->child_id])
            ->assertJsonCount(2, 'data.keys');

        expect($response->json('data.keys'))->toEqualCanonicalizing([
            ['child_id' => $copied->child_id, 'key_version' => 1, 'wrapped_dek' => 'copy-a', 'source' => 'recovery_copy'],
            ['child_id' => $shared->child_id, 'key_version' => 1, 'wrapped_dek' => 'dek-'.$shared->child_id, 'source' => 'shared'],
        ]);
        expect($response->getContent())->not->toContain('other-copy')->not->toContain('other-dek');
    });

    it('gives the same 422 for a wrong key, an unknown email and an account without a key', function () {
        $withKey = userWithRecoveryKey();
        $withoutKey = User::factory()->create();

        $responses = [
            $this->postJson('/api/auth/recovery/start', ['email' => $withKey->email, 'recovery_verifier' => str_repeat('0', 64)]),
            $this->postJson('/api/auth/recovery/start', ['email' => 'nobody@example.com', 'recovery_verifier' => RECOVERY_VERIFIER]),
            $this->postJson('/api/auth/recovery/start', ['email' => $withoutKey->email, 'recovery_verifier' => RECOVERY_VERIFIER]),
        ];

        foreach ($responses as $response) {
            $response->assertStatus(422)
                ->assertExactJson([
                    'message' => RECOVERY_MISMATCH,
                    'errors' => ['recovery_verifier' => [RECOVERY_MISMATCH]],
                ]);
        }
    });

    it('runs a bcrypt check even when the account does not exist', function () {
        Hash::shouldReceive('make')->zeroOrMoreTimes()->andReturn('$2y$12$'.str_repeat('a', 53));
        Hash::shouldReceive('check')->once()->andReturn(false);

        $this->postJson('/api/auth/recovery/start', ['email' => 'nobody@example.com', 'recovery_verifier' => RECOVERY_VERIFIER])
            ->assertStatus(422);
    });

    it('refuses demo accounts', function () {
        $demo = userWithRecoveryKey(['email' => 'alex@'.DemoDataService::EMAIL_DOMAIN]);

        $this->postJson('/api/auth/recovery/start', ['email' => $demo->email, 'recovery_verifier' => RECOVERY_VERIFIER])
            ->assertStatus(422)
            ->assertJsonPath('errors.recovery_verifier.0', RECOVERY_MISMATCH);
    });
});

describe('POST /api/auth/recovery/complete', function () {
    it('rotates the password and keeps the key pair', function () {
        $user = userWithRecoveryKey(['totp_confirmed_at' => null]);
        $originalPublicKey = $user->public_key;
        $originalSalt = $user->master_key_salt;
        $copied = albumKeyFor($user, recoveryDek: 'copy-a');
        $shared = albumKeyFor($user, EncryptionKey::WRAP_PUBLIC_KEY);
        $uncopied = albumKeyFor($user);
        $user->createToken('old-session');
        DB::table('password_reset_tokens')->insert(['email' => $user->email, 'token' => hash('sha256', 'x'), 'created_at' => now()]);

        $other = User::factory()->create();
        $otherKey = EncryptionKey::create([
            'child_id' => $uncopied->child_id,
            'user_id' => $other->id,
            'encrypted_dek' => 'other-dek',
            'key_version' => 1,
        ]);

        $this->postJson('/api/auth/recovery/complete', recoveryCompletePayload($user, [
            ['child_id' => $copied->child_id, 'key_version' => 1, 'encrypted_dek' => 'rewrapped-a'],
            ['child_id' => $shared->child_id, 'key_version' => 1, 'encrypted_dek' => 'rewrapped-b'],
        ]))
            ->assertOk()
            ->assertJsonStructure(['message'])
            ->assertJsonMissingPath('token');

        $fresh = $user->fresh();
        expect(Hash::check(str_repeat('e', 64), $fresh->password_hash))->toBeTrue();
        expect($fresh->master_key_salt)->toBe(str_repeat('d', 64))->not->toBe($originalSalt);
        expect($fresh->encrypted_private_key)->toBe('new-kek-wrapped-private');
        expect($fresh->public_key)->toBe($originalPublicKey);
        expect($fresh->recovery_verifier_hash)->not->toBeNull();
        expect($fresh->recovery_wrapped_private_key)->toBe('recovery-wrapped-private');

        $copiedFresh = $copied->fresh();
        expect($copiedFresh->encrypted_dek)->toBe('rewrapped-a');
        expect($copiedFresh->wrap_type)->toBe(EncryptionKey::WRAP_KEK);
        expect($copiedFresh->recovery_dek)->toBe('copy-a');

        $sharedFresh = $shared->fresh();
        expect($sharedFresh->encrypted_dek)->toBe('rewrapped-b');
        expect($sharedFresh->wrap_type)->toBe(EncryptionKey::WRAP_KEK);
        expect($sharedFresh->recovery_dek)->toBeNull();

        expect($uncopied->fresh())->toBeNull();
        expect($otherKey->fresh()->encrypted_dek)->toBe('other-dek');
        expect($fresh->tokens()->count())->toBe(0);
        $this->assertDatabaseMissing('password_reset_tokens', ['email' => $user->email]);

        $this->postJson('/api/auth/login', ['email' => $user->email, 'auth_hash' => UserFactory::AUTH_HASH])->assertStatus(422);
        $this->postJson('/api/auth/login', ['email' => $user->email, 'auth_hash' => str_repeat('e', 64)])->assertOk();
    });

    it('keeps MFA, so signing in afterwards still asks for it', function () {
        $user = userWithRecoveryKey([
            'totp_secret_encrypted' => 'JBSWY3DPEHPK3PXP',
            'totp_confirmed_at' => now(),
        ]);

        $this->postJson('/api/auth/recovery/complete', recoveryCompletePayload($user, []))->assertOk();

        expect($user->fresh()->totp_confirmed_at)->not->toBeNull();
        $this->postJson('/api/auth/login', ['email' => $user->email, 'auth_hash' => str_repeat('e', 64)])
            ->assertOk()
            ->assertJsonPath('mfa_required', true);
    });

    it('gives 409 and changes nothing when the key set changed', function () {
        $user = userWithRecoveryKey();
        $copied = albumKeyFor($user, recoveryDek: 'copy-a');
        albumKeyFor($user, EncryptionKey::WRAP_PUBLIC_KEY);
        $user->createToken('session');

        $this->postJson('/api/auth/recovery/complete', recoveryCompletePayload($user, [
            ['child_id' => $copied->child_id, 'key_version' => 1, 'encrypted_dek' => 'rewrapped-a'],
        ]))
            ->assertStatus(409)
            ->assertJsonPath('message', 'Your album keys changed while you were doing this. Try again.');

        $fresh = $user->fresh();
        expect(Hash::check(UserFactory::AUTH_HASH, $fresh->password_hash))->toBeTrue();
        expect($copied->fresh()->encrypted_dek)->toBe('dek-'.$copied->child_id);
        expect($fresh->tokens()->count())->toBe(1);
        expect(EncryptionKey::where('user_id', $user->id)->count())->toBe(2);
    });

    it('gives 409 for extra keys and duplicates', function () {
        $user = userWithRecoveryKey();
        $copied = albumKeyFor($user, recoveryDek: 'copy-a');
        $uncopied = albumKeyFor($user);

        $this->postJson('/api/auth/recovery/complete', recoveryCompletePayload($user, [
            ['child_id' => $copied->child_id, 'key_version' => 1, 'encrypted_dek' => 'rewrapped-a'],
            ['child_id' => $uncopied->child_id, 'key_version' => 1, 'encrypted_dek' => 'garbage'],
        ]))->assertStatus(409);

        $this->postJson('/api/auth/recovery/complete', recoveryCompletePayload($user, [
            ['child_id' => $copied->child_id, 'key_version' => 1, 'encrypted_dek' => 'rewrapped-a'],
            ['child_id' => $copied->child_id, 'key_version' => 1, 'encrypted_dek' => 'rewrapped-b'],
        ]))->assertStatus(409);

        expect($copied->fresh()->encrypted_dek)->toBe('dek-'.$copied->child_id);
        expect($uncopied->fresh())->not->toBeNull();
    });

    it('gives the same 422 as start for a wrong key, unknown email or demo account', function () {
        $user = userWithRecoveryKey();
        $demo = userWithRecoveryKey(['email' => 'sam@'.DemoDataService::EMAIL_DOMAIN]);

        $this->postJson('/api/auth/recovery/complete', recoveryCompletePayload($user, [], str_repeat('0', 64)))
            ->assertStatus(422)
            ->assertJsonPath('errors.recovery_verifier.0', RECOVERY_MISMATCH);

        $unknown = recoveryCompletePayload($user, []);
        $unknown['email'] = 'nobody@example.com';
        $this->postJson('/api/auth/recovery/complete', $unknown)
            ->assertStatus(422)
            ->assertJsonPath('errors.recovery_verifier.0', RECOVERY_MISMATCH);

        $this->postJson('/api/auth/recovery/complete', recoveryCompletePayload($demo, []))
            ->assertStatus(422)
            ->assertJsonPath('errors.recovery_verifier.0', RECOVERY_MISMATCH);

        expect(Hash::check(UserFactory::AUTH_HASH, $user->fresh()->password_hash))->toBeTrue();
        expect(Hash::check(UserFactory::AUTH_HASH, $demo->fresh()->password_hash))->toBeTrue();
    });
});

describe('avapeek:password-reset', function () {
    it('creates a hashed token and prints the reset URL', function () {
        config(['app.frontend_url' => 'https://photos.example.com/']);
        $user = User::factory()->create();

        $this->artisan('avapeek:password-reset', ['email' => $user->email])
            ->expectsOutputToContain('https://photos.example.com/reset-password#t=')
            ->expectsOutputToContain('Expires in 24 hours.')
            ->assertSuccessful();

        $row = DB::table('password_reset_tokens')->where('email', $user->email)->first();
        expect($row)->not->toBeNull();
        expect($row->token)->toMatch('/\A[0-9a-f]{64}\z/');
    });

    it('prints a token that previews and differs from what is stored', function () {
        config(['app.frontend_url' => 'https://photos.example.com']);
        $user = User::factory()->create();

        Artisan::call('avapeek:password-reset', ['email' => $user->email]);
        preg_match('/#t=([A-Za-z0-9]{64})/', Artisan::output(), $matches);
        $token = $matches[1];

        expect(DB::table('password_reset_tokens')->where('token', $token)->exists())->toBeFalse();
        $this->postJson('/api/auth/password-reset/preview', ['token' => $token])
            ->assertOk()
            ->assertJsonPath('data.email', $user->email);
    });

    it('replaces the previous link when run again and changes nothing else', function () {
        $user = userWithRecoveryKey();
        albumKeyFor($user);
        $first = resetTokenFor($user);

        $this->artisan('avapeek:password-reset', ['email' => $user->email])
            ->expectsOutputToContain('This account has a recovery key')
            ->assertSuccessful();

        expect(DB::table('password_reset_tokens')->where('email', $user->email)->count())->toBe(1);
        $this->postJson('/api/auth/password-reset/preview', ['token' => $first])->assertNotFound();
        expect(Hash::check(UserFactory::AUTH_HASH, $user->fresh()->password_hash))->toBeTrue();
        expect(EncryptionKey::where('user_id', $user->id)->count())->toBe(1);
    });

    it('fails for an unknown email', function () {
        $this->artisan('avapeek:password-reset', ['email' => 'nobody@example.com'])->assertFailed();
        expect(DB::table('password_reset_tokens')->count())->toBe(0);
    });

    it('refuses demo accounts', function () {
        $demo = User::factory()->create(['email' => 'rose@'.DemoDataService::EMAIL_DOMAIN]);

        $this->artisan('avapeek:password-reset', ['email' => $demo->email])->assertFailed();
        expect(DB::table('password_reset_tokens')->count())->toBe(0);
    });

    it('clears MFA with --clear-mfa', function () {
        $user = User::factory()->create([
            'totp_secret_encrypted' => 'JBSWY3DPEHPK3PXP',
            'totp_confirmed_at' => now(),
            'mfa_recovery_codes_hash' => '[]',
        ]);
        WebAuthnCredential::factory()->create(['user_id' => $user->id]);

        $this->artisan('avapeek:password-reset', ['email' => $user->email, '--clear-mfa' => true])->assertSuccessful();

        $fresh = $user->fresh();
        expect($fresh->totp_secret_encrypted)->toBeNull();
        expect($fresh->totp_confirmed_at)->toBeNull();
        expect($fresh->mfa_recovery_codes_hash)->toBeNull();
        expect($fresh->hasMfaEnabled())->toBeFalse();
    });

    it('keeps MFA without --clear-mfa', function () {
        $user = User::factory()->create(['totp_secret_encrypted' => 'JBSWY3DPEHPK3PXP', 'totp_confirmed_at' => now()]);

        $this->artisan('avapeek:password-reset', ['email' => $user->email])->assertSuccessful();

        expect($user->fresh()->hasMfaEnabled())->toBeTrue();
    });
});

describe('POST /api/auth/password-reset/preview', function () {
    it('shows whose account the link is for', function () {
        $user = userWithRecoveryKey();
        $token = resetTokenFor($user);

        $this->postJson('/api/auth/password-reset/preview', ['token' => $token])
            ->assertOk()
            ->assertExactJson(['data' => [
                'email' => $user->email,
                'display_name' => $user->display_name,
                'has_recovery_key' => true,
            ]]);
    });

    it('gives 404 for unknown, malformed and expired tokens', function () {
        $user = User::factory()->create();
        $expired = resetTokenFor($user, now()->subHours(25));

        foreach ([$expired, Str::random(64), 'short', hash('sha256', $expired)] as $token) {
            $this->postJson('/api/auth/password-reset/preview', ['token' => $token])
                ->assertNotFound()
                ->assertExactJson(['message' => 'This reset link is invalid or has expired.']);
        }
    });
});

describe('POST /api/auth/password-reset/complete', function () {
    it('replaces the key pair, drops all keys and signs out everywhere', function () {
        $user = userWithRecoveryKey();
        albumKeyFor($user, recoveryDek: 'copy');
        albumKeyFor($user, EncryptionKey::WRAP_PUBLIC_KEY);
        $user->createToken('old-session');
        $token = resetTokenFor($user);

        $other = User::factory()->create();
        $otherKey = albumKeyFor($other);

        $this->postJson('/api/auth/password-reset/complete', resetCompletePayload($token))
            ->assertOk()
            ->assertJsonStructure(['message']);

        $fresh = $user->fresh();
        expect(Hash::check(str_repeat('9', 64), $fresh->password_hash))->toBeTrue();
        expect($fresh->master_key_salt)->toBe(str_repeat('f', 64));
        expect($fresh->public_key)->toBe('brand-new-public');
        expect($fresh->encrypted_private_key)->toBe('brand-new-private');
        expect($fresh->recovery_verifier_hash)->toBeNull();
        expect($fresh->recovery_wrapped_private_key)->toBeNull();
        expect($fresh->recovery_key_created_at)->toBeNull();
        expect($fresh->keys_reset_at)->not->toBeNull();
        expect(EncryptionKey::where('user_id', $user->id)->count())->toBe(0);
        expect($otherKey->fresh())->not->toBeNull();
        expect($fresh->tokens()->count())->toBe(0);
        $this->assertDatabaseMissing('password_reset_tokens', ['email' => $user->email]);

        $this->postJson('/api/auth/login', ['email' => $user->email, 'auth_hash' => UserFactory::AUTH_HASH])->assertStatus(422);
        $this->postJson('/api/auth/login', ['email' => $user->email, 'auth_hash' => str_repeat('9', 64)])->assertOk();
    });

    it('cannot be reused', function () {
        $user = User::factory()->create();
        $token = resetTokenFor($user);

        $this->postJson('/api/auth/password-reset/complete', resetCompletePayload($token))->assertOk();
        $this->postJson('/api/auth/password-reset/complete', resetCompletePayload($token))->assertNotFound();
    });

    it('gives 404 for an expired token and changes nothing', function () {
        $user = User::factory()->create();
        albumKeyFor($user);
        $token = resetTokenFor($user, now()->subHours(25));

        $this->postJson('/api/auth/password-reset/complete', resetCompletePayload($token))
            ->assertNotFound()
            ->assertJsonPath('message', 'This reset link is invalid or has expired.');

        expect(Hash::check(UserFactory::AUTH_HASH, $user->fresh()->password_hash))->toBeTrue();
        expect(EncryptionKey::where('user_id', $user->id)->count())->toBe(1);
    });

    it('lists the user to co-admins with keys_reset_at afterwards', function () {
        $owner = User::factory()->create();
        $ownerKey = albumKeyFor($owner);
        $member = User::factory()->create();
        ChildUser::create(['child_id' => $ownerKey->child_id, 'user_id' => $member->id, 'role' => 'member']);
        EncryptionKey::create([
            'child_id' => $ownerKey->child_id,
            'user_id' => $member->id,
            'encrypted_dek' => 'member-dek',
            'key_version' => 1,
        ]);

        $this->actingAs($owner, 'sanctum')
            ->getJson('/api/encryption-keys/pending-grants')
            ->assertOk()
            ->assertJsonCount(0, 'data');

        $this->postJson('/api/auth/password-reset/complete', resetCompletePayload(resetTokenFor($member)))->assertOk();

        $response = $this->actingAs($owner, 'sanctum')
            ->getJson('/api/encryption-keys/pending-grants')
            ->assertOk()
            ->assertJsonCount(1, 'data')
            ->assertJsonPath('data.0.user_id', $member->id)
            ->assertJsonPath('data.0.public_key', 'brand-new-public');

        expect($response->json('data.0.keys_reset_at'))->toBeString();
    });

    it('reports keys_reset_at as null for members who never reset', function () {
        $owner = User::factory()->create();
        $ownerKey = albumKeyFor($owner);
        $member = User::factory()->create();
        ChildUser::create(['child_id' => $ownerKey->child_id, 'user_id' => $member->id, 'role' => 'member']);

        $this->actingAs($owner, 'sanctum')
            ->getJson('/api/encryption-keys/pending-grants')
            ->assertOk()
            ->assertJsonPath('data.0.keys_reset_at', null);
    });
});

describe('rate limits', function () {
    it('applies the account-recovery limiter to the four public routes', function (string $path) {
        $route = Route::getRoutes()->match(request()->create($path, 'POST'));

        expect($route->gatherMiddleware())->toContain('throttle:account-recovery');
    })->with([
        '/api/auth/recovery/start',
        '/api/auth/recovery/complete',
        '/api/auth/password-reset/preview',
        '/api/auth/password-reset/complete',
    ]);

    it('allows 5 attempts a minute per IP', function () {
        foreach (range(1, 5) as $attempt) {
            $this->postJson('/api/auth/recovery/start', ['email' => "user{$attempt}@example.com", 'recovery_verifier' => RECOVERY_VERIFIER])
                ->assertStatus(422);
        }

        $this->postJson('/api/auth/recovery/start', ['email' => 'user6@example.com', 'recovery_verifier' => RECOVERY_VERIFIER])
            ->assertStatus(429);
    });

    it('allows 10 attempts an hour per email across IPs', function () {
        foreach (range(1, 10) as $attempt) {
            $this->withServerVariables(['REMOTE_ADDR' => "10.0.0.{$attempt}"])
                ->postJson('/api/auth/recovery/start', ['email' => 'Target@example.com', 'recovery_verifier' => RECOVERY_VERIFIER])
                ->assertStatus(422);
        }

        $this->withServerVariables(['REMOTE_ADDR' => '10.0.0.99'])
            ->postJson('/api/auth/recovery/start', ['email' => 'target@example.com', 'recovery_verifier' => RECOVERY_VERIFIER])
            ->assertStatus(429);
    });
});

/**
 * @return array{child: Child, owner: User, member: User}
 */
function albumOwnedWithMember(string $memberRole = 'member'): array
{
    $owner = User::factory()->create();
    $member = User::factory()->create();
    $child = Child::factory()->create(['created_by' => $owner->id]);
    ChildUser::create(['child_id' => $child->id, 'user_id' => $owner->id, 'role' => 'owner']);
    ChildUser::create(['child_id' => $child->id, 'user_id' => $member->id, 'role' => $memberRole]);

    return ['child' => $child, 'owner' => $owner, 'member' => $member];
}

describe('POST /api/children/{child}/members/{user}/password-reset', function () {
    it('lets the owner create a link that completes a reset', function () {
        ['child' => $child, 'owner' => $owner, 'member' => $member] = albumOwnedWithMember();

        $response = $this->actingAs($owner, 'sanctum')
            ->postJson("/api/children/{$child->id}/members/{$member->id}/password-reset")
            ->assertCreated();

        $token = $response->json('data.token');
        expect($token)->toMatch('/\A[A-Za-z0-9]{64}\z/');
        expect($response->json('data.expires_at'))->toBeString();
        expect(array_keys($response->json('data')))->toEqualCanonicalizing(['token', 'expires_at']);

        $row = DB::table('password_reset_tokens')->where('email', $member->email)->first();
        expect($row->token)->toBe(hash('sha256', $token));
        expect((int) $row->created_by)->toBe($owner->id);
        expect(Hash::check(UserFactory::AUTH_HASH, $member->fresh()->password_hash))->toBeTrue();

        $this->postJson('/api/auth/password-reset/complete', resetCompletePayload($token))->assertOk();
        expect($member->fresh()->public_key)->toBe('brand-new-public');
    });

    it('is forbidden to admins and members', function (string $role) {
        ['child' => $child, 'member' => $caller] = albumOwnedWithMember($role);
        $target = User::factory()->create();
        ChildUser::create(['child_id' => $child->id, 'user_id' => $target->id, 'role' => 'member']);

        $this->actingAs($caller, 'sanctum')
            ->postJson("/api/children/{$child->id}/members/{$target->id}/password-reset")
            ->assertForbidden();

        expect(DB::table('password_reset_tokens')->count())->toBe(0);
    })->with(['admin', 'member']);

    it('refuses the caller themselves', function () {
        ['child' => $child, 'owner' => $owner] = albumOwnedWithMember();

        $this->actingAs($owner, 'sanctum')
            ->postJson("/api/children/{$child->id}/members/{$owner->id}/password-reset")
            ->assertStatus(422);
    });

    it('gives 404 for a non-member, including members of another album only (IDOR)', function () {
        ['child' => $childA, 'owner' => $ownerA] = albumOwnedWithMember();
        ['member' => $onlyInB] = albumOwnedWithMember();
        $stranger = User::factory()->create();

        foreach ([$onlyInB, $stranger] as $target) {
            $this->actingAs($ownerA, 'sanctum')
                ->postJson("/api/children/{$childA->id}/members/{$target->id}/password-reset")
                ->assertNotFound();
        }

        expect(DB::table('password_reset_tokens')->count())->toBe(0);
    });

    it('refuses demo accounts', function () {
        ['child' => $child, 'owner' => $owner] = albumOwnedWithMember();
        $demo = User::factory()->create(['email' => 'ben@'.DemoDataService::EMAIL_DOMAIN]);
        ChildUser::create(['child_id' => $child->id, 'user_id' => $demo->id, 'role' => 'member']);

        $this->actingAs($owner, 'sanctum')
            ->postJson("/api/children/{$child->id}/members/{$demo->id}/password-reset")
            ->assertStatus(422);
    });

    it('refuses someone who owns any album', function () {
        ['child' => $child, 'owner' => $owner, 'member' => $member] = albumOwnedWithMember();
        $ownAlbum = Child::factory()->create(['created_by' => $member->id]);
        ChildUser::create(['child_id' => $ownAlbum->id, 'user_id' => $member->id, 'role' => 'owner']);

        $this->actingAs($owner, 'sanctum')
            ->postJson("/api/children/{$child->id}/members/{$member->id}/password-reset")
            ->assertStatus(422)
            ->assertJsonPath('message', 'Album owners can\'t be reset from here. They can use their recovery key, or whoever runs your Avapeek server can create a link.');

        expect(DB::table('password_reset_tokens')->count())->toBe(0);
    });

    it('replaces the earlier link when regenerated', function () {
        ['child' => $child, 'owner' => $owner, 'member' => $member] = albumOwnedWithMember();
        $url = "/api/children/{$child->id}/members/{$member->id}/password-reset";

        $first = $this->actingAs($owner, 'sanctum')->postJson($url)->assertCreated()->json('data.token');
        $second = $this->actingAs($owner, 'sanctum')->postJson($url)->assertCreated()->json('data.token');

        expect($second)->not->toBe($first);
        expect(DB::table('password_reset_tokens')->where('email', $member->email)->count())->toBe(1);
        $this->postJson('/api/auth/password-reset/preview', ['token' => $first])->assertNotFound();
        $this->postJson('/api/auth/password-reset/preview', ['token' => $second])->assertOk();
    });

    it('is limited to 10 links an hour per caller', function () {
        ['child' => $child, 'owner' => $owner, 'member' => $member] = albumOwnedWithMember();
        $url = "/api/children/{$child->id}/members/{$member->id}/password-reset";

        foreach (range(1, 10) as $ignored) {
            $this->actingAs($owner, 'sanctum')->postJson($url)->assertCreated();
        }

        $this->actingAs($owner, 'sanctum')->postJson($url)->assertStatus(429);
    });
});

describe('DELETE /api/children/{child}/members/{user}/password-reset', function () {
    it('revokes the link', function () {
        ['child' => $child, 'owner' => $owner, 'member' => $member] = albumOwnedWithMember();
        $token = resetTokenFor($member);

        $this->actingAs($owner, 'sanctum')
            ->deleteJson("/api/children/{$child->id}/members/{$member->id}/password-reset")
            ->assertNoContent();

        $this->postJson('/api/auth/password-reset/preview', ['token' => $token])->assertNotFound();
    });

    it('gives 404 for a non-member and leaves their link alone', function () {
        ['child' => $childA, 'owner' => $ownerA] = albumOwnedWithMember();
        ['member' => $onlyInB] = albumOwnedWithMember();
        resetTokenFor($onlyInB);

        $this->actingAs($ownerA, 'sanctum')
            ->deleteJson("/api/children/{$childA->id}/members/{$onlyInB->id}/password-reset")
            ->assertNotFound();

        expect(DB::table('password_reset_tokens')->where('email', $onlyInB->email)->exists())->toBeTrue();
    });

    it('is forbidden to admins', function () {
        ['child' => $child, 'member' => $admin] = albumOwnedWithMember('admin');
        $target = User::factory()->create();
        ChildUser::create(['child_id' => $child->id, 'user_id' => $target->id, 'role' => 'member']);
        resetTokenFor($target);

        $this->actingAs($admin, 'sanctum')
            ->deleteJson("/api/children/{$child->id}/members/{$target->id}/password-reset")
            ->assertForbidden();

        expect(DB::table('password_reset_tokens')->where('email', $target->email)->exists())->toBeTrue();
    });
});

describe('reset links and signing in', function () {
    it('removes the link when the user signs in with their password', function () {
        $user = User::factory()->create();
        $token = resetTokenFor($user);

        $this->postJson('/api/auth/login', ['email' => $user->email, 'auth_hash' => UserFactory::AUTH_HASH])->assertOk();

        $this->assertDatabaseMissing('password_reset_tokens', ['email' => $user->email]);
        $this->postJson('/api/auth/password-reset/preview', ['token' => $token])->assertNotFound();
    });

    it('keeps the link after a failed sign-in or an unfinished MFA challenge', function () {
        $user = User::factory()->create(['totp_secret_encrypted' => 'JBSWY3DPEHPK3PXP', 'totp_confirmed_at' => now()]);
        resetTokenFor($user);

        $this->postJson('/api/auth/login', ['email' => $user->email, 'auth_hash' => str_repeat('0', 64)])->assertStatus(422);
        $this->postJson('/api/auth/login', ['email' => $user->email, 'auth_hash' => UserFactory::AUTH_HASH])
            ->assertOk()
            ->assertJsonPath('mfa_required', true);

        $this->assertDatabaseHas('password_reset_tokens', ['email' => $user->email]);
    });
});

describe('GET /api/children/{child} reset_link_expires_at', function () {
    it('shows active links to the owner only', function () {
        ['child' => $child, 'owner' => $owner, 'member' => $member] = albumOwnedWithMember();
        $admin = User::factory()->create();
        ChildUser::create(['child_id' => $child->id, 'user_id' => $admin->id, 'role' => 'admin']);
        resetTokenFor($member);
        resetTokenFor($admin, now()->subHours(25));

        $members = collect($this->actingAs($owner, 'sanctum')
            ->getJson("/api/children/{$child->id}")
            ->assertOk()
            ->json('data.members'))->keyBy('id');

        expect($members[$member->id]['reset_link_expires_at'])->toBeString();
        expect($members[$admin->id]['reset_link_expires_at'])->toBeNull();
        expect($members[$owner->id]['reset_link_expires_at'])->toBeNull();
        expect($members[$member->id])->not->toHaveKey('email');

        $adminView = $this->actingAs($admin, 'sanctum')
            ->getJson("/api/children/{$child->id}")
            ->assertOk()
            ->json('data.members');

        foreach ($adminView as $row) {
            expect($row)->not->toHaveKey('reset_link_expires_at');
        }
    });
});
