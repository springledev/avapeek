<?php

use App\Models\Child;
use App\Models\ChildUser;
use App\Models\Photo;
use App\Models\ShareLink;
use App\Models\User;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Storage;

function shareLinkMember(Child $child, string $role = 'member', ?User $user = null, bool $canUpload = true): User
{
    $user ??= User::factory()->create();
    ChildUser::create(['child_id' => $child->id, 'user_id' => $user->id, 'role' => $role, 'can_upload' => $canUpload]);

    return $user;
}

function shareLinkPhoto(Child $child, ?User $uploader = null): Photo
{
    $photo = Photo::factory()->create(['uploaded_by' => ($uploader ?? User::factory()->create())->id]);
    $photo->children()->attach($child->id, [
        'encrypted_pek' => base64_encode(random_bytes(48)),
        'iv_pek' => base64_encode(random_bytes(12)),
    ]);

    return $photo;
}

/**
 * @param  array<int, Photo>  $photos
 * @return array<string, mixed>
 */
function shareLinkPayload(array $photos, array $extra = []): array
{
    return array_merge([
        'photos' => array_map(fn (Photo $photo) => [
            'photo_id' => $photo->id,
            'encrypted_pek' => base64_encode(random_bytes(48)),
            'iv_pek' => base64_encode(random_bytes(12)),
        ], $photos),
    ], $extra);
}

beforeEach(function () {
    Storage::fake('s3');
});

describe('POST /api/children/{child}/share-links', function () {
    it('requires authentication', function () {
        $child = Child::factory()->create();

        $this->postJson("/api/children/{$child->id}/share-links", [])->assertUnauthorized();
    });

    it('lets an admin create a link and stores only the token hash and ciphertext', function () {
        $child = Child::factory()->create();
        $admin = shareLinkMember($child, 'admin');
        $photos = [shareLinkPhoto($child), shareLinkPhoto($child)];
        $payload = shareLinkPayload($photos, [
            'expires_in_days' => 7,
            'label_enc' => base64_encode(random_bytes(40)),
            'iv_label' => bin2hex(random_bytes(16)),
        ]);

        $response = $this->actingAs($admin, 'sanctum')
            ->postJson("/api/children/{$child->id}/share-links", $payload)
            ->assertCreated()
            ->assertJsonPath('data.photo_count', 2)
            ->assertJsonPath('data.created_by.id', $admin->id)
            ->assertJsonPath('data.label_enc', $payload['label_enc']);

        $token = $response->json('data.token');
        expect($token)->toBeString()->toHaveLength(ShareLink::TOKEN_LENGTH)
            ->and($token)->toMatch('/^[A-Za-z0-9]+$/');

        $link = ShareLink::sole();
        expect($link->token_hash)->toBe(hash('sha256', $token))
            ->and($link->expires_at->between(now()->addDays(7)->subMinute(), now()->addDays(7)->addMinute()))->toBeTrue();

        $this->assertDatabaseMissing('share_links', ['token_hash' => $token]);
        expect(DB::table('share_link_photo')->where('share_link_id', $link->id)->count())->toBe(2);
        $this->assertDatabaseHas('share_link_photo', [
            'share_link_id' => $link->id,
            'photo_id' => $photos[0]->id,
            'encrypted_pek' => $payload['photos'][0]['encrypted_pek'],
        ]);
    });

    it('creates a link that never expires when no expiry is given', function () {
        $child = Child::factory()->create();
        $owner = shareLinkMember($child, 'owner');

        $this->actingAs($owner, 'sanctum')
            ->postJson("/api/children/{$child->id}/share-links", shareLinkPayload([shareLinkPhoto($child)]))
            ->assertCreated()
            ->assertJsonPath('data.expires_at', null);
    });

    it('lets an uploader share their own photos but not photos of others', function () {
        $child = Child::factory()->create();
        $member = shareLinkMember($child);
        $mine = shareLinkPhoto($child, $member);
        $theirs = shareLinkPhoto($child);

        $this->actingAs($member, 'sanctum')
            ->postJson("/api/children/{$child->id}/share-links", shareLinkPayload([$mine]))
            ->assertCreated();

        $this->actingAs($member, 'sanctum')
            ->postJson("/api/children/{$child->id}/share-links", shareLinkPayload([$mine, $theirs]))
            ->assertForbidden();

        expect(ShareLink::count())->toBe(1);
    });

    it('rejects a view only member even for their own photos', function () {
        $child = Child::factory()->create();
        $member = shareLinkMember($child, canUpload: false);
        $mine = shareLinkPhoto($child, $member);

        $this->actingAs($member, 'sanctum')
            ->postJson("/api/children/{$child->id}/share-links", shareLinkPayload([$mine]))
            ->assertForbidden();
    });

    it('rejects non members', function () {
        $child = Child::factory()->create();
        shareLinkMember($child, 'owner');
        $photo = shareLinkPhoto($child);
        $outsider = User::factory()->create();

        $this->actingAs($outsider, 'sanctum')
            ->postJson("/api/children/{$child->id}/share-links", shareLinkPayload([$photo]))
            ->assertForbidden();

        expect(ShareLink::count())->toBe(0);
    });

    it('rejects photo ids of another child, unknown ids and duplicates', function () {
        $child = Child::factory()->create();
        $other = Child::factory()->create();
        $owner = shareLinkMember($child, 'owner');
        shareLinkMember($other, 'owner', $owner);
        $own = shareLinkPhoto($child);
        $foreign = shareLinkPhoto($other);

        $this->actingAs($owner, 'sanctum')
            ->postJson("/api/children/{$child->id}/share-links", shareLinkPayload([$own, $foreign]))
            ->assertUnprocessable();

        $unknown = shareLinkPayload([$own]);
        $unknown['photos'][] = ['photo_id' => 999999, 'encrypted_pek' => base64_encode(random_bytes(48)), 'iv_pek' => base64_encode(random_bytes(12))];
        $this->actingAs($owner, 'sanctum')
            ->postJson("/api/children/{$child->id}/share-links", $unknown)
            ->assertUnprocessable();

        $this->actingAs($owner, 'sanctum')
            ->postJson("/api/children/{$child->id}/share-links", shareLinkPayload([$own, $own]))
            ->assertUnprocessable();

        expect(ShareLink::count())->toBe(0);
    });

    it('validates wraps, expiry, label and the photo limit', function (array $override) {
        $child = Child::factory()->create();
        $owner = shareLinkMember($child, 'owner');
        $payload = array_merge(shareLinkPayload([shareLinkPhoto($child)]), $override);

        $this->actingAs($owner, 'sanctum')
            ->postJson("/api/children/{$child->id}/share-links", $payload)
            ->assertUnprocessable();
    })->with([
        'empty photos' => [['photos' => []]],
        'too many photos' => [['photos' => array_map(fn ($i) => ['photo_id' => $i, 'encrypted_pek' => base64_encode(random_bytes(48)), 'iv_pek' => base64_encode(random_bytes(12))], range(1, 501))]],
        'short wrap' => [['photos' => [['photo_id' => 1, 'encrypted_pek' => base64_encode(random_bytes(32)), 'iv_pek' => base64_encode(random_bytes(12))]]]],
        'bad expiry' => [['expires_in_days' => 3]],
        'label without iv' => [['label_enc' => base64_encode('x')]],
        'bad label iv' => [['label_enc' => base64_encode('x'), 'iv_label' => 'zz']],
    ]);
});

describe('GET /api/children/{child}/share-links', function () {
    it('shows admins every active link and members only their own', function () {
        $child = Child::factory()->create();
        $admin = shareLinkMember($child, 'admin');
        $member = shareLinkMember($child);
        $photo = shareLinkPhoto($child);

        $adminLink = ShareLink::factory()->create(['child_id' => $child->id, 'created_by' => $admin->id]);
        $memberLink = ShareLink::factory()->create(['child_id' => $child->id, 'created_by' => $member->id]);
        $adminLink->photos()->attach($photo->id, ['encrypted_pek' => 'x', 'iv_pek' => 'y']);
        ShareLink::factory()->revoked()->create(['child_id' => $child->id, 'created_by' => $admin->id]);
        ShareLink::factory()->expired()->create(['child_id' => $child->id, 'created_by' => $admin->id]);
        ShareLink::factory()->create(['created_by' => $admin->id]);

        $adminIds = $this->actingAs($admin, 'sanctum')
            ->getJson("/api/children/{$child->id}/share-links")
            ->assertOk()
            ->json('data.*.id');
        expect($adminIds)->toEqualCanonicalizing([$adminLink->id, $memberLink->id]);

        $this->actingAs($member, 'sanctum')
            ->getJson("/api/children/{$child->id}/share-links")
            ->assertOk()
            ->assertJsonCount(1, 'data')
            ->assertJsonPath('data.0.id', $memberLink->id);

        $listed = $this->actingAs($admin, 'sanctum')->getJson("/api/children/{$child->id}/share-links")->json('data');
        $entry = collect($listed)->firstWhere('id', $adminLink->id);
        expect($entry['photo_count'])->toBe(1)
            ->and($entry)->not->toHaveKey('token')
            ->and($entry)->not->toHaveKey('token_hash');
    });

    it('forbids non members', function () {
        $child = Child::factory()->create();
        shareLinkMember($child, 'owner');

        $this->actingAs(User::factory()->create(), 'sanctum')
            ->getJson("/api/children/{$child->id}/share-links")
            ->assertForbidden();
    });
});

describe('DELETE /api/share-links/{shareLink}', function () {
    it('lets the creator revoke their link', function () {
        $child = Child::factory()->create();
        $member = shareLinkMember($child);
        $link = ShareLink::factory()->create(['child_id' => $child->id, 'created_by' => $member->id]);

        $this->actingAs($member, 'sanctum')->deleteJson("/api/share-links/{$link->id}")->assertNoContent();

        expect($link->fresh()->revoked_at)->not->toBeNull();
    });

    it('lets an owner or admin revoke any link of the child', function (string $role) {
        $child = Child::factory()->create();
        $creator = shareLinkMember($child);
        $admin = shareLinkMember($child, $role);
        $link = ShareLink::factory()->create(['child_id' => $child->id, 'created_by' => $creator->id]);

        $this->actingAs($admin, 'sanctum')->deleteJson("/api/share-links/{$link->id}")->assertNoContent();

        expect($link->fresh()->revoked_at)->not->toBeNull();
    })->with(['owner', 'admin']);

    it('forbids another member and hides the link from outsiders', function () {
        $child = Child::factory()->create();
        $creator = shareLinkMember($child);
        $otherMember = shareLinkMember($child);
        $link = ShareLink::factory()->create(['child_id' => $child->id, 'created_by' => $creator->id]);

        $this->actingAs($otherMember, 'sanctum')->deleteJson("/api/share-links/{$link->id}")->assertForbidden();
        $this->actingAs(User::factory()->create(), 'sanctum')->deleteJson("/api/share-links/{$link->id}")->assertNotFound();
        $this->actingAs($creator, 'sanctum')->deleteJson('/api/share-links/999999')->assertNotFound();

        expect($link->fresh()->revoked_at)->toBeNull();
    });

    it('does not let a creator who left the child revoke through it', function () {
        $child = Child::factory()->create();
        $creator = shareLinkMember($child);
        $link = ShareLink::factory()->create(['child_id' => $child->id, 'created_by' => $creator->id]);
        ChildUser::where('user_id', $creator->id)->delete();

        $this->actingAs($creator, 'sanctum')->deleteJson("/api/share-links/{$link->id}")->assertNotFound();
    });
});
