<?php

use App\Models\Child;
use App\Models\ChildUser;
use App\Models\Comment;
use App\Models\Photo;
use App\Models\ShareLink;
use App\Models\Tag;
use App\Models\User;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;

/**
 * @return array{token: string, link: ShareLink, child: Child, creator: User}
 */
function publicShareFixture(array $attributes = [], ?callable $state = null): array
{
    $child = Child::factory()->create(['name_enc' => 'U2VjcmV0S2lkTmFtZUNpcGhlcnRleHQ=', 'slug' => 'secret-kid-slug-'.Str::lower(Str::random(8))]);
    $creator = User::factory()->create(['display_name' => 'Uploader Person']);
    ChildUser::create(['child_id' => $child->id, 'user_id' => $creator->id, 'role' => 'owner']);
    $token = Str::random(ShareLink::TOKEN_LENGTH);
    $factory = ShareLink::factory()->withToken($token);
    if ($state) {
        $factory = $state($factory);
    }
    $link = $factory->create(array_merge(['child_id' => $child->id, 'created_by' => $creator->id], $attributes));

    return ['token' => $token, 'link' => $link, 'child' => $child, 'creator' => $creator];
}

function publicSharePhoto(array $share, array $attributes = []): Photo
{
    $photo = Photo::factory()->create(array_merge(['uploaded_by' => $share['creator']->id], $attributes));
    $photo->children()->attach($share['child']->id, ['encrypted_pek' => 'child-wrap', 'iv_pek' => 'child-iv']);
    $share['link']->photos()->attach($photo->id, ['encrypted_pek' => 'link-wrap-'.$photo->id, 'iv_pek' => 'link-iv']);

    return $photo;
}

function assertPublicShareHeaders(TestResponse $response): void
{
    expect($response->headers->get('Referrer-Policy'))->toBe('no-referrer')
        ->and($response->headers->get('Cache-Control'))->toContain('no-store');
}

beforeEach(function () {
    Storage::fake('s3');
});

describe('GET /api/public/shares/{token}', function () {
    it('lists the linked photos with link-key wraps and presigned thumbnails, without auth', function () {
        $share = publicShareFixture(['expires_at' => now()->addDay()]);
        $photo = publicSharePhoto($share, [
            'name_encrypted' => 'name-ct',
            'iv_name' => str_repeat('a', 32),
            'lqip_encrypted' => 'lqip-ct',
            'iv_lqip' => str_repeat('b', 32),
            'exif_encrypted' => 'exif-ct',
            'iv_exif' => str_repeat('c', 32),
        ]);

        $response = $this->getJson("/api/public/shares/{$share['token']}")
            ->assertOk()
            ->assertJsonCount(1, 'data')
            ->assertJsonPath('data.0.id', $photo->uuid)
            ->assertJsonPath('data.0.encrypted_pek', 'link-wrap-'.$photo->id)
            ->assertJsonPath('data.0.iv_pek', 'link-iv')
            ->assertJsonPath('data.0.name_encrypted', 'name-ct')
            ->assertJsonPath('data.0.lqip', 'lqip-ct')
            ->assertJsonPath('meta.total', 1);

        assertPublicShareHeaders($response);
        expect($response->json('data.0.thumbnail_url'))->toBeString()->not->toBeEmpty();
        expect($share['link']->fresh()->view_count)->toBe(1);
    });

    it('leaks nothing about the child, uploader, comments, tags, exif or other photos', function () {
        $share = publicShareFixture(['label_enc' => 'label-ct', 'iv_label' => str_repeat('d', 32)]);
        $photo = publicSharePhoto($share, ['exif_encrypted' => 'exif-ct', 'iv_exif' => str_repeat('c', 32)]);
        $tag = Tag::factory()->create(['child_id' => $share['child']->id]);
        $photo->tags()->attach($tag->id);
        Comment::factory()->create(['photo_id' => $photo->id, 'user_id' => $share['creator']->id]);
        $other = Photo::factory()->create(['uploaded_by' => $share['creator']->id]);
        $other->children()->attach($share['child']->id, ['encrypted_pek' => 'x', 'iv_pek' => 'y']);

        $response = $this->getJson("/api/public/shares/{$share['token']}")->assertOk();
        $body = $response->getContent();

        expect(array_keys($response->json('data.0')))->toEqualCanonicalizing([
            'id', 'encrypted_pek', 'iv_pek', 'iv_thumbnail', 'iv_original', 'lqip', 'iv_lqip',
            'original_mime', 'size_bytes', 'width', 'height', 'name_encrypted', 'iv_name', 'taken_at',
            'thumbnail_url',
        ])
            ->and(array_keys($response->json('link')))->toBe(['expires_at'])
            ->and($response->json('data'))->toHaveCount(1);

        foreach ([
            'U2VjcmV0S2lkTmFtZUNpcGhlcnRleHQ=', 'secret-kid-slug', 'Uploader Person', 'child-wrap', 'label-ct', 'exif-ct',
            $tag->name_encrypted, $other->uuid, $share['link']->token_hash, '"child_id"', '"uploaded_by"',
        ] as $secret) {
            expect($body)->not->toContain($secret);
        }
    });

    it('answers 404 for unknown, revoked and expired tokens', function () {
        $this->getJson('/api/public/shares/'.Str::random(ShareLink::TOKEN_LENGTH))->assertNotFound();

        $revoked = publicShareFixture(state: fn ($f) => $f->revoked());
        publicSharePhoto($revoked);
        assertPublicShareHeaders($this->getJson("/api/public/shares/{$revoked['token']}")->assertNotFound());

        $expired = publicShareFixture(state: fn ($f) => $f->expired());
        publicSharePhoto($expired);
        $this->getJson("/api/public/shares/{$expired['token']}")->assertNotFound();
    });

    it('does not accept the stored hash as a token', function () {
        $share = publicShareFixture();

        $this->getJson("/api/public/shares/{$share['link']->token_hash}")->assertNotFound();
    });

    it('stops working once the creator is no longer a member of the child', function () {
        $share = publicShareFixture();
        publicSharePhoto($share);
        ChildUser::where('user_id', $share['creator']->id)->delete();

        $this->getJson("/api/public/shares/{$share['token']}")->assertNotFound();
    });

    it('drops photos that were deleted or removed from the child', function () {
        $share = publicShareFixture();
        $kept = publicSharePhoto($share);
        $deleted = publicSharePhoto($share);
        $detached = publicSharePhoto($share);
        $deleted->delete();
        $detached->children()->detach($share['child']->id);

        $this->getJson("/api/public/shares/{$share['token']}")
            ->assertOk()
            ->assertJsonCount(1, 'data')
            ->assertJsonPath('data.0.id', $kept->uuid);
    });

    it('paginates large links', function () {
        $share = publicShareFixture();
        foreach (range(1, 61) as $i) {
            publicSharePhoto($share);
        }

        $this->getJson("/api/public/shares/{$share['token']}")
            ->assertOk()
            ->assertJsonCount(60, 'data')
            ->assertJsonPath('meta.last_page', 2);
        $this->getJson("/api/public/shares/{$share['token']}?page=2")
            ->assertOk()
            ->assertJsonCount(1, 'data');

        expect($share['link']->fresh()->view_count)->toBe(1);
    });

    it('is throttled per client', function () {
        foreach (range(1, 60) as $i) {
            $this->getJson('/api/public/shares/'.Str::random(ShareLink::TOKEN_LENGTH))->assertNotFound();
        }

        assertPublicShareHeaders($this->getJson('/api/public/shares/'.Str::random(ShareLink::TOKEN_LENGTH))->assertTooManyRequests());
    });
});

describe('GET /api/public/shares/{token}/photos/{photo}/original', function () {
    it('returns a presigned url for a photo in the link', function () {
        $share = publicShareFixture();
        $photo = publicSharePhoto($share);

        $response = $this->getJson("/api/public/shares/{$share['token']}/photos/{$photo->uuid}/original")
            ->assertOk();

        assertPublicShareHeaders($response);
        expect(array_keys($response->json('data')))->toBe(['presigned_url'])
            ->and($response->json('data.presigned_url'))->toContain($photo->uuid);
    });

    it('answers 404 for photos outside the link, even of the same child or another link', function () {
        $share = publicShareFixture();
        publicSharePhoto($share);
        $sameChild = Photo::factory()->create(['uploaded_by' => $share['creator']->id]);
        $sameChild->children()->attach($share['child']->id, ['encrypted_pek' => 'x', 'iv_pek' => 'y']);
        $otherShare = publicShareFixture();
        $otherLinkPhoto = publicSharePhoto($otherShare);

        foreach ([$sameChild->uuid, $otherLinkPhoto->uuid, (string) Str::uuid()] as $uuid) {
            $this->getJson("/api/public/shares/{$share['token']}/photos/{$uuid}/original")->assertNotFound();
        }

        $this->getJson("/api/public/shares/{$share['token']}/photos/{$sameChild->id}/original")->assertNotFound();
    });

    it('answers 404 once the link is revoked or the photo left the child', function () {
        $share = publicShareFixture();
        $photo = publicSharePhoto($share);
        $detached = publicSharePhoto($share);
        $detached->children()->detach($share['child']->id);

        $this->getJson("/api/public/shares/{$share['token']}/photos/{$detached->uuid}/original")->assertNotFound();

        $share['link']->update(['revoked_at' => now()]);
        $this->getJson("/api/public/shares/{$share['token']}/photos/{$photo->uuid}/original")->assertNotFound();
    });
});
