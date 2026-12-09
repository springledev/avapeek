<?php

use App\Models\Child;
use App\Models\ChildUser;
use App\Models\EncryptionKey;
use App\Models\User;
use Illuminate\Support\Arr;

describe('POST /api/children', function () {
    it('creates a child profile and assigns the user as owner', function () {
        $user = User::factory()->create();

        $response = $this->actingAs($user, 'sanctum')
            ->postJson('/api/children', $details = encryptedChildDetails());

        $response->assertStatus(201)
            ->assertJsonPath('data.name_enc', $details['name_enc'])
            ->assertJsonPath('data.iv_name', $details['iv_name'])
            ->assertJsonPath('data.birth_date_enc', $details['birth_date_enc'])
            ->assertJsonPath('data.iv_birth_date', $details['iv_birth_date'])
            ->assertJsonMissingPath('data.name')
            ->assertJsonMissingPath('data.birth_date')
            ->assertJsonMissingPath('data.age')
            ->assertJsonPath('data.role', 'owner')
            ->assertJsonPath('data.relationship', 'parent')
            ->assertJsonPath('data.member_count', 1)
            ->assertJsonPath('data.storage_used', 0);

        $this->assertDatabaseHas('children', [
            'name_enc' => $details['name_enc'],
            'created_by' => $user->id,
        ]);

        $childId = $response->json('data.id');

        $this->assertDatabaseHas('child_users', [
            'child_id' => $childId,
            'user_id' => $user->id,
            'role' => 'owner',
            'relationship' => 'parent',
        ]);

    });

    it('assigns an avatar_color from the palette', function () {
        $user = User::factory()->create();

        $response = $this->actingAs($user, 'sanctum')
            ->postJson('/api/children', Arr::only(encryptedChildDetails(), ['name_enc', 'iv_name']));

        $color = $response->json('data.avatar_color');

        expect($color)->toMatch('/^#[0-9A-F]{6}$/');
    });

    it('allows creating a child without a birth_date', function () {
        $user = User::factory()->create();

        $response = $this->actingAs($user, 'sanctum')
            ->postJson('/api/children', Arr::only(encryptedChildDetails(), ['name_enc', 'iv_name']));

        $response->assertStatus(201)
            ->assertJsonPath('data.birth_date_enc', null)
            ->assertJsonPath('data.iv_birth_date', null);
    });

    it('requires authentication', function () {
        $response = $this->postJson('/api/children', encryptedChildDetails());

        $response->assertStatus(401);
    });

    it('validates required fields', function () {
        $user = User::factory()->create();

        $response = $this->actingAs($user, 'sanctum')
            ->postJson('/api/children', []);

        $response->assertStatus(422)
            ->assertJsonValidationErrors(['name_enc', 'iv_name']);
    });

    it('validates ciphertext max length', function () {
        $user = User::factory()->create();

        $response = $this->actingAs($user, 'sanctum')
            ->postJson('/api/children', [
                'name_enc' => str_repeat('a', 1025),
                'iv_name' => bin2hex(random_bytes(16)),
            ]);

        $response->assertStatus(422)
            ->assertJsonValidationErrors(['name_enc']);
    });

    it('rejects plaintext and non-base64 values', function () {
        $user = User::factory()->create();

        $this->actingAs($user, 'sanctum')
            ->postJson('/api/children', ['name' => 'Emma', 'birth_date' => '2024-03-15'])
            ->assertStatus(422)
            ->assertJsonValidationErrors(['name_enc', 'iv_name']);

        $this->actingAs($user, 'sanctum')
            ->postJson('/api/children', [...encryptedChildDetails(), 'name_enc' => 'Emma is not base64!'])
            ->assertStatus(422)
            ->assertJsonValidationErrors(['name_enc']);

        $this->actingAs($user, 'sanctum')
            ->postJson('/api/children', [...encryptedChildDetails(), 'birth_date_enc' => '2024-03-15'])
            ->assertStatus(422)
            ->assertJsonValidationErrors(['birth_date_enc']);

        $this->actingAs($user, 'sanctum')
            ->postJson('/api/children', [...encryptedChildDetails(), 'iv_name' => 'short'])
            ->assertStatus(422)
            ->assertJsonValidationErrors(['iv_name']);

        $this->actingAs($user, 'sanctum')
            ->postJson('/api/children', Arr::only(encryptedChildDetails(), ['name_enc', 'iv_name', 'birth_date_enc']))
            ->assertStatus(422)
            ->assertJsonValidationErrors(['iv_birth_date']);

        expect(Child::count())->toBe(0);
    });

    it('gives random slugs that are not derived from the name', function () {
        $user = User::factory()->create();

        $slugs = collect(range(1, 3))->map(fn () => $this->actingAs($user, 'sanctum')
            ->postJson('/api/children', encryptedChildDetails())
            ->assertCreated()
            ->json('data.slug'));

        expect($slugs->unique())->toHaveCount(3)
            ->and($slugs->every(fn ($slug) => preg_match('/^[a-z0-9]{10}$/', $slug) === 1))->toBeTrue();
    });
});

describe('GET /api/children', function () {
    it('returns children the authenticated user belongs to', function () {
        $user = User::factory()->create();
        $otherUser = User::factory()->create();

        $child1 = Child::factory()->create(['created_by' => $user->id]);
        ChildUser::create([
            'child_id' => $child1->id,
            'user_id' => $user->id,
            'role' => 'owner',
            'relationship' => 'parent',
        ]);

        $child2 = Child::factory()->create(['created_by' => $otherUser->id]);
        ChildUser::create([
            'child_id' => $child2->id,
            'user_id' => $user->id,
            'role' => 'member',
            'relationship' => 'grandparent',
        ]);
        ChildUser::create([
            'child_id' => $child2->id,
            'user_id' => $otherUser->id,
            'role' => 'owner',
            'relationship' => 'parent',
        ]);

        $child3 = Child::factory()->create(['created_by' => $otherUser->id]);
        ChildUser::create([
            'child_id' => $child3->id,
            'user_id' => $otherUser->id,
            'role' => 'owner',
            'relationship' => 'parent',
        ]);

        $response = $this->actingAs($user, 'sanctum')
            ->getJson('/api/children');

        $response->assertStatus(200)
            ->assertJsonCount(2, 'data');

        $ids = collect($response->json('data'))->pluck('id')->toArray();
        expect($ids)->toContain($child1->id);
        expect($ids)->toContain($child2->id);
        expect($ids)->not->toContain($child3->id);
    });

    it('returns correct role and relationship for each child', function () {
        $user = User::factory()->create();

        $child = Child::factory()->create(['created_by' => $user->id]);
        ChildUser::create([
            'child_id' => $child->id,
            'user_id' => $user->id,
            'role' => 'owner',
            'relationship' => 'parent',
        ]);

        $response = $this->actingAs($user, 'sanctum')
            ->getJson('/api/children');

        $response->assertJsonPath('data.0.role', 'owner')
            ->assertJsonPath('data.0.relationship', 'parent');
    });

    it('includes member_count in the response', function () {
        $user = User::factory()->create();
        $member = User::factory()->create();

        $child = Child::factory()->create(['created_by' => $user->id]);
        ChildUser::create([
            'child_id' => $child->id,
            'user_id' => $user->id,
            'role' => 'owner',
            'relationship' => 'parent',
        ]);
        ChildUser::create([
            'child_id' => $child->id,
            'user_id' => $member->id,
            'role' => 'member',
            'relationship' => 'grandparent',
        ]);

        $response = $this->actingAs($user, 'sanctum')
            ->getJson('/api/children');

        $response->assertJsonPath('data.0.member_count', 2);
    });

    it('returns only ciphertext for name and birth date', function () {
        $user = User::factory()->create();

        $child = Child::factory()->create([
            'created_by' => $user->id,
            ...encryptedChildDetails(),
        ]);
        ChildUser::create([
            'child_id' => $child->id,
            'user_id' => $user->id,
            'role' => 'owner',
        ]);

        $response = $this->actingAs($user, 'sanctum')
            ->getJson('/api/children');

        $response->assertJsonPath('data.0.name_enc', $child->name_enc)
            ->assertJsonPath('data.0.birth_date_enc', $child->birth_date_enc)
            ->assertJsonMissingPath('data.0.name')
            ->assertJsonMissingPath('data.0.birth_date')
            ->assertJsonMissingPath('data.0.age');
    });

    it('requires authentication', function () {
        $response = $this->getJson('/api/children');

        $response->assertStatus(401);
    });
});

describe('GET /api/children/{child}', function () {
    it('returns child details including members', function () {
        $user = User::factory()->create();
        $member = User::factory()->create([
            'display_name' => 'Grandma Sue',
        ]);

        $child = Child::factory()->create([
            ...encryptedChildDetails(),
            'created_by' => $user->id,
        ]);
        ChildUser::create([
            'child_id' => $child->id,
            'user_id' => $user->id,
            'role' => 'owner',
            'relationship' => 'parent',
        ]);
        ChildUser::create([
            'child_id' => $child->id,
            'user_id' => $member->id,
            'role' => 'member',
            'relationship' => 'grandparent',
        ]);

        $response = $this->actingAs($user, 'sanctum')
            ->getJson("/api/children/{$child->id}");

        $response->assertStatus(200)
            ->assertJsonPath('data.name_enc', $child->name_enc)
            ->assertJsonPath('data.iv_name', $child->iv_name)
            ->assertJsonPath('data.birth_date_enc', $child->birth_date_enc)
            ->assertJsonMissingPath('data.name')
            ->assertJsonMissingPath('data.birth_date')
            ->assertJsonMissingPath('data.age')
            ->assertJsonPath('data.storage_used', 0);

        $members = $response->json('data.members');
        expect($members)->toHaveCount(2);
        expect(collect($members)->pluck('display_name')->toArray())
            ->toContain('Grandma Sue');
    });

    it('flags members with a key, awaiting a key, or without a private key yet', function () {
        $owner = User::factory()->create();
        $keyed = User::factory()->create();
        $waiting = User::factory()->create();
        $noPrivateKey = User::factory()->create(['encrypted_private_key' => null]);
        $child = Child::factory()->create(['created_by' => $owner->id]);
        foreach ([[$owner, 'owner'], [$keyed, 'member'], [$waiting, 'member'], [$noPrivateKey, 'member']] as [$u, $role]) {
            ChildUser::create(['child_id' => $child->id, 'user_id' => $u->id, 'role' => $role]);
        }
        foreach ([$owner, $keyed] as $u) {
            EncryptionKey::create(['child_id' => $child->id, 'user_id' => $u->id, 'encrypted_dek' => 'x', 'wrap_type' => 'kek', 'key_version' => 1]);
        }

        $members = collect($this->actingAs($owner, 'sanctum')->getJson("/api/children/{$child->id}")->assertOk()->json('data.members'))->keyBy('id');

        expect($members[$owner->id]['has_key'])->toBeTrue()
            ->and($members[$keyed->id])->toMatchArray(['has_key' => true, 'awaiting_key' => false])
            ->and($members[$waiting->id])->toMatchArray(['has_key' => false, 'awaiting_key' => true])
            ->and($members[$noPrivateKey->id])->toMatchArray(['has_key' => false, 'awaiting_key' => false])
            ->and($members[$waiting->id])->not->toHaveKey('encrypted_private_key');
    });

    it('prevents non-members from viewing child details', function () {
        $user = User::factory()->create();
        $owner = User::factory()->create();

        $child = Child::factory()->create(['created_by' => $owner->id]);
        ChildUser::create([
            'child_id' => $child->id,
            'user_id' => $owner->id,
            'role' => 'owner',
        ]);

        $response = $this->actingAs($user, 'sanctum')
            ->getJson("/api/children/{$child->id}");

        $response->assertStatus(403);
    });

    it('requires authentication', function () {
        $child = Child::factory()->create();

        $response = $this->getJson("/api/children/{$child->id}");

        $response->assertStatus(401);
    });
});

describe('POST /api/encryption-keys', function () {
    it('stores a wrapped DEK for a child the user is a member of', function () {
        $user = User::factory()->create();
        $child = Child::factory()->create(['created_by' => $user->id]);
        ChildUser::create([
            'child_id' => $child->id,
            'user_id' => $user->id,
            'role' => 'owner',
        ]);

        $wrappedDek = base64_encode(random_bytes(64));

        $response = $this->actingAs($user, 'sanctum')
            ->postJson('/api/encryption-keys', [
                'child_id' => $child->id,
                'wrapped_dek' => $wrappedDek,
            ]);

        $response->assertStatus(201)
            ->assertJsonPath('data.child_id', $child->id)
            ->assertJsonPath('data.key_version', 1);

        $this->assertDatabaseHas('encryption_keys', [
            'child_id' => $child->id,
            'user_id' => $user->id,
            'encrypted_dek' => $wrappedDek,
            'key_version' => 1,
        ]);
    });

    it('prevents storing a DEK for a child the user is not a member of', function () {
        $user = User::factory()->create();
        $owner = User::factory()->create();
        $child = Child::factory()->create(['created_by' => $owner->id]);
        ChildUser::create([
            'child_id' => $child->id,
            'user_id' => $owner->id,
            'role' => 'owner',
        ]);

        $response = $this->actingAs($user, 'sanctum')
            ->postJson('/api/encryption-keys', [
                'child_id' => $child->id,
                'wrapped_dek' => base64_encode(random_bytes(64)),
            ]);

        $response->assertStatus(403);
    });

    it('requires authentication', function () {
        $response = $this->postJson('/api/encryption-keys', [
            'child_id' => 1,
            'wrapped_dek' => 'test',
        ]);

        $response->assertStatus(401);
    });

    it('validates required fields', function () {
        $user = User::factory()->create();

        $response = $this->actingAs($user, 'sanctum')
            ->postJson('/api/encryption-keys', []);

        $response->assertStatus(422)
            ->assertJsonValidationErrors(['child_id', 'wrapped_dek']);
    });
});
