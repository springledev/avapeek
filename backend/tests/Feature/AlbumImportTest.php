<?php

use App\Models\Child;
use App\Models\ChildUser;
use App\Models\Comment;
use App\Models\EncryptionKey;
use App\Models\Photo;
use App\Models\StorageUsage;
use App\Models\Tag;
use App\Models\UploadIntent;
use App\Models\User;
use App\Services\PushBatcher;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;

beforeEach(function () {
    $disk = Storage::fake('s3');
    $disk->buildTemporaryUploadUrlsUsing(fn (string $path) => [
        'url' => 'https://bucket.example-storage.test/'.$path.'?X-Amz-Signature=put',
        'headers' => [],
    ]);
    $this->disk = $disk;
});

function importB64(int $bytes): string
{
    return base64_encode(random_bytes($bytes));
}

function importHexIv(): string
{
    return bin2hex(random_bytes(16));
}

/**
 * @return array<string, mixed>
 */
function importAlbumPayload(array $overrides = []): array
{
    return array_merge(encryptedChildDetails(), [
        'archive_id' => (string) Str::uuid(),
        'avatar_color' => '#4ECDC4',
        'wrapped_dek' => importB64(60),
        'tags' => [
            ['ref' => 't1', 'name_encrypted' => importB64(20), 'iv_name' => importHexIv()],
            ['ref' => 't2', 'name_encrypted' => importB64(20), 'iv_name' => importHexIv()],
        ],
    ], $overrides);
}

/**
 * @return array<string, mixed>
 */
function importPhotoPayload(array $overrides = []): array
{
    return array_merge([
        'import_ref' => 'p1',
        'iv' => importHexIv(),
        'iv_thumbnail' => importHexIv(),
        'original_mime' => 'image/jpeg',
        'size_bytes' => 900,
        'width' => 10,
        'height' => 10,
        'name_encrypted' => importB64(30),
        'iv_name' => importHexIv(),
        'exif_encrypted' => importB64(80),
        'iv_exif' => importHexIv(),
        'lqip_encrypted' => importB64(120),
        'iv_lqip' => importHexIv(),
        'encrypted_pek' => importB64(48),
        'iv_pek' => importB64(12),
        'taken_at' => '2021-04-05T10:00:00Z',
        'created_at' => '2021-04-06T08:30:00Z',
    ], $overrides);
}

/**
 * @return array<string, mixed>
 */
function importCommentPayload(array $overrides = []): array
{
    return array_merge([
        'photo_ref' => 'p1',
        'ref' => 'c1',
        'body_encrypted' => importB64(40),
        'iv_body' => importHexIv(),
        'created_at' => '2021-05-01T12:00:00Z',
        'original_author_enc' => importB64(28),
        'iv_original_author' => importHexIv(),
    ], $overrides);
}

/**
 * Creates an imported album for a fresh user through the API.
 *
 * @return array{0: User, 1: Child}
 */
function importedAlbum($test): array
{
    $user = User::factory()->create();
    $childId = $test->actingAs($user, 'sanctum')
        ->postJson('/api/imports', importAlbumPayload())
        ->assertCreated()
        ->json('data.child.id');

    return [$user, Child::findOrFail($childId)];
}

function proxyImport($test, User $user, Child $child, array $overrides = [])
{
    return $test->actingAs($user, 'sanctum')->post("/api/imports/{$child->id}/photos", array_merge(importPhotoPayload($overrides), [
        'file' => UploadedFile::fake()->create('original.enc', 1),
        'thumbnail' => UploadedFile::fake()->create('thumb.webp', 1),
    ]), ['Accept' => 'application/json']);
}

/** Opens an upload intent through the API and simulates the browser PUTs. */
function importIntent($test, User $user): UploadIntent
{
    $uuid = $test->actingAs($user, 'sanctum')
        ->postJson('/api/photos/upload-intent', ['original_bytes' => 1000, 'thumbnail_bytes' => 100, 'original_mime' => 'image/jpeg'])
        ->assertCreated()
        ->json('data.uuid');

    $intent = UploadIntent::where('uuid', $uuid)->firstOrFail();
    $test->disk->put($intent->original_path, str_repeat('o', 1000));
    $test->disk->put($intent->thumbnail_path, str_repeat('t', 100));

    return $intent;
}

describe('POST /api/imports', function () {
    it('creates the album, owner membership, the wrapped key and tags in one go', function () {
        $user = User::factory()->create();
        $payload = importAlbumPayload();

        $response = $this->actingAs($user, 'sanctum')->postJson('/api/imports', $payload)->assertCreated();

        $child = Child::findOrFail($response->json('data.child.id'));
        $key = EncryptionKey::where('child_id', $child->id)->where('user_id', $user->id)->sole();
        expect($child->name_enc)->toBe($payload['name_enc'])
            ->and($child->birth_date_enc)->toBe($payload['birth_date_enc'])
            ->and($child->avatar_color)->toBe('#4ECDC4')
            ->and($child->import_archive_id)->toBe($payload['archive_id'])
            ->and(ChildUser::where('child_id', $child->id)->where('user_id', $user->id)->value('role'))->toBe('owner')
            ->and($key->encrypted_dek)->toBe($payload['wrapped_dek'])
            ->and($key->wrap_type)->toBe(EncryptionKey::WRAP_KEK)
            ->and(Tag::where('child_id', $child->id)->orderBy('id')->pluck('import_ref')->all())->toBe(['t1', 't2'])
            ->and(collect($response->json('data.tags'))->pluck('ref')->all())->toBe(['t1', 't2'])
            ->and($response->json('data.photos'))->toBe([]);
    });

    it('resumes the same album when the archive is sent again, adding only missing tags', function () {
        $user = User::factory()->create();
        $payload = importAlbumPayload();
        $first = $this->actingAs($user, 'sanctum')->postJson('/api/imports', $payload)->assertCreated();

        $payload['tags'][] = ['ref' => 't3', 'name_encrypted' => importB64(20), 'iv_name' => importHexIv()];
        $second = $this->actingAs($user, 'sanctum')->postJson('/api/imports', $payload)->assertOk();

        expect($second->json('data.child.id'))->toBe($first->json('data.child.id'))
            ->and(Child::count())->toBe(1)
            ->and(EncryptionKey::count())->toBe(1)
            ->and(Tag::count())->toBe(3);
    });

    it('creates a separate album when another user imports the same archive', function () {
        $payload = importAlbumPayload();
        $this->actingAs(User::factory()->create(), 'sanctum')->postJson('/api/imports', $payload)->assertCreated();
        $this->actingAs(User::factory()->create(), 'sanctum')->postJson('/api/imports', $payload)->assertCreated();

        expect(Child::count())->toBe(2);
    });

    it('does not resume into an album the importer no longer owns', function () {
        $user = User::factory()->create();
        $payload = importAlbumPayload();
        $childId = $this->actingAs($user, 'sanctum')->postJson('/api/imports', $payload)->assertCreated()->json('data.child.id');
        ChildUser::where('child_id', $childId)->where('user_id', $user->id)->update(['role' => 'admin']);

        $this->actingAs($user, 'sanctum')->postJson('/api/imports', $payload)->assertConflict();
    });

    it('refuses an album that would not fit the storage quota before creating anything', function () {
        config(['avapeek.storage.limit_bytes' => 5000]);
        StorageUsage::global()->update(['used_bytes' => 4000]);

        $this->actingAs(User::factory()->create(), 'sanctum')
            ->postJson('/api/imports', importAlbumPayload(['total_bytes' => 2000]))
            ->assertStatus(413);

        expect(Child::count())->toBe(0);
    });

    it('accepts ciphertext only', function (array $bad) {
        $this->actingAs(User::factory()->create(), 'sanctum')
            ->postJson('/api/imports', importAlbumPayload($bad))
            ->assertUnprocessable();

        expect(Child::count())->toBe(0);
    })->with([
        'plaintext name' => [['name' => 'Ava']],
        'plaintext birth date' => [['birth_date' => '2020-01-01']],
        'name that is not base64' => [['name_enc' => 'Ava Smith']],
        'iv that is not hex' => [['iv_name' => str_repeat('z', 32)]],
        'unwrapped key material' => [['wrapped_dek' => base64_encode(str_repeat('k', 32))]],
        'raw dek' => [['dek' => base64_encode(str_repeat('k', 32))]],
        'plaintext tag name' => [['tags' => [['ref' => 't1', 'name' => 'Beach', 'name_encrypted' => 'QmVhY2g=', 'iv_name' => str_repeat('a', 32)]]]],
        'tag name that is not base64' => [['tags' => [['ref' => 't1', 'name_encrypted' => 'Beach day', 'iv_name' => str_repeat('a', 32)]]]],
        'bad archive id' => [['archive_id' => 'not-a-uuid']],
    ]);

    it('requires authentication', function () {
        $this->postJson('/api/imports', importAlbumPayload())->assertUnauthorized();
    });
});

describe('import authorization', function () {
    it('allows only the owner of the imported album on every import endpoint', function () {
        [, $child] = importedAlbum($this);
        $admin = User::factory()->create();
        ChildUser::create(['child_id' => $child->id, 'user_id' => $admin->id, 'role' => 'admin']);
        $member = User::factory()->create();
        ChildUser::create(['child_id' => $child->id, 'user_id' => $member->id, 'role' => 'member', 'can_upload' => true]);
        $outsider = User::factory()->create();

        foreach ([$admin, $member, $outsider] as $user) {
            $this->actingAs($user, 'sanctum')->getJson("/api/imports/{$child->id}")->assertForbidden();
            proxyImport($this, $user, $child)->assertForbidden();
            $this->actingAs($user, 'sanctum')
                ->postJson("/api/imports/{$child->id}/photos/".Str::uuid().'/complete', importPhotoPayload())
                ->assertForbidden();
            $this->actingAs($user, 'sanctum')
                ->postJson("/api/imports/{$child->id}/comments", ['comments' => [importCommentPayload()]])
                ->assertForbidden();
        }

        expect(Photo::count())->toBe(0)->and(Comment::count())->toBe(0);
    });

    it('cannot complete another user\'s upload intent into an imported album', function () {
        [$owner, $child] = importedAlbum($this);
        [$other] = importedAlbum($this);
        $intent = importIntent($this, $other);

        $this->actingAs($owner, 'sanctum')
            ->postJson("/api/imports/{$child->id}/photos/{$intent->uuid}/complete", importPhotoPayload())
            ->assertNotFound();

        expect(Photo::count())->toBe(0);
    });

    it('refuses to import into an album that was not created by an import', function () {
        $user = User::factory()->create();
        $child = Child::factory()->create(['created_by' => $user->id]);
        ChildUser::create(['child_id' => $child->id, 'user_id' => $user->id, 'role' => 'owner']);
        $intent = importIntent($this, $user);

        $this->actingAs($user, 'sanctum')->getJson("/api/imports/{$child->id}")->assertConflict();
        proxyImport($this, $user, $child)->assertConflict();
        $this->actingAs($user, 'sanctum')
            ->postJson("/api/imports/{$child->id}/photos/{$intent->uuid}/complete", importPhotoPayload())
            ->assertConflict();
        $this->actingAs($user, 'sanctum')
            ->postJson("/api/imports/{$child->id}/comments", ['comments' => [importCommentPayload()]])
            ->assertConflict();

        expect(Photo::count())->toBe(0);
    });
});

describe('POST /api/imports/{child}/photos (proxy)', function () {
    it('stores the archived ciphertext with its PEK wrap, ref, tags and original upload time', function () {
        [$user, $child] = importedAlbum($this);
        $tagId = Tag::where('child_id', $child->id)->where('import_ref', 't1')->value('id');
        $payload = importPhotoPayload(['tag_ids' => [$tagId]]);

        $response = proxyImport($this, $user, $child, $payload)->assertCreated();

        $photo = Photo::findOrFail($response->json('data.id'));
        $pivot = $photo->children()->withPivot('import_ref')->first()->pivot;
        expect($photo->uploaded_by)->toBe($user->id)
            ->and($photo->name_encrypted)->toBe($payload['name_encrypted'])
            ->and($photo->lqip_encrypted)->toBe($payload['lqip_encrypted'])
            ->and($photo->iv_original)->toBe($payload['iv'])
            ->and($photo->created_at->toIso8601String())->toBe('2021-04-06T08:30:00+00:00')
            ->and($pivot->encrypted_pek)->toBe($payload['encrypted_pek'])
            ->and($pivot->iv_pek)->toBe($payload['iv_pek'])
            ->and($pivot->import_ref)->toBe('p1')
            ->and($photo->tags()->pluck('tags.id')->all())->toBe([$tagId])
            ->and((int) StorageUsage::global()->used_bytes)->toBe((int) $photo->stored_bytes);
    });

    it('is idempotent: re-importing a ref answers 200 and stores nothing new', function () {
        [$user, $child] = importedAlbum($this);
        $first = proxyImport($this, $user, $child)->assertCreated();
        $usage = (int) StorageUsage::global()->used_bytes;
        $files = count($this->disk->allFiles());

        $second = proxyImport($this, $user, $child)->assertOk();

        expect($second->json('data.id'))->toBe($first->json('data.id'))
            ->and(Photo::count())->toBe(1)
            ->and((int) StorageUsage::global()->used_bytes)->toBe($usage)
            ->and(count($this->disk->allFiles()))->toBe($files);
    });

    it('enforces the storage quota', function () {
        [$user, $child] = importedAlbum($this);
        config(['avapeek.storage.limit_bytes' => 100]);

        proxyImport($this, $user, $child)->assertStatus(413);

        expect(Photo::count())->toBe(0)->and($this->disk->allFiles())->toBe([]);
    });

    it('accepts ciphertext only', function (array $bad) {
        [$user, $child] = importedAlbum($this);

        proxyImport($this, $user, $child, $bad)->assertUnprocessable();

        expect(Photo::count())->toBe(0);
    })->with([
        'plaintext file name' => [['name' => 'IMG_0001.jpg']],
        'file name that is not base64' => [['name_encrypted' => 'IMG_0001.jpg']],
        'plaintext exif' => [['exif' => '{"lat":1}']],
        'exif that is not base64' => [['exif_encrypted' => '{"lat": 52.1}']],
        'iv that is not hex' => [['iv' => str_repeat('z', 32)]],
        'pek that is not a wrapped key' => [['encrypted_pek' => base64_encode(str_repeat('k', 32))]],
        'missing ref' => [['import_ref' => null]],
        'ref with path characters' => [['import_ref' => '../p1']],
        'children map' => [['children' => '{}']],
        'upload time in the future' => [['created_at' => '2999-01-01T00:00:00Z']],
    ]);

    it('rejects tags from another album', function () {
        [$user, $child] = importedAlbum($this);
        $foreign = Tag::factory()->create();

        proxyImport($this, $user, $child, ['tag_ids' => [$foreign->id]])->assertUnprocessable();

        expect(Photo::count())->toBe(0);
    });

    it('does not send a new-photo push for imported history', function () {
        [$user, $child] = importedAlbum($this);
        $batcher = Mockery::mock(PushBatcher::class);
        $batcher->shouldNotReceive('record');
        $this->app->instance(PushBatcher::class, $batcher);

        proxyImport($this, $user, $child)->assertCreated();
    });
});

describe('POST /api/imports/{child}/photos/{uuid}/complete (direct)', function () {
    it('completes a direct upload into the imported album', function () {
        [$user, $child] = importedAlbum($this);
        $intent = importIntent($this, $user);

        $response = $this->actingAs($user, 'sanctum')
            ->postJson("/api/imports/{$child->id}/photos/{$intent->uuid}/complete", importPhotoPayload())
            ->assertCreated();

        $photo = Photo::findOrFail($response->json('data.id'));
        expect($photo->uuid)->toBe($intent->uuid)
            ->and((int) $photo->stored_bytes)->toBe(1100)
            ->and($photo->created_at->toIso8601String())->toBe('2021-04-06T08:30:00+00:00')
            ->and(UploadIntent::count())->toBe(0)
            ->and($child->photos()->wherePivot('import_ref', 'p1')->count())->toBe(1);
    });

    it('discards a duplicate upload of an already imported ref', function () {
        [$user, $child] = importedAlbum($this);
        $first = importIntent($this, $user);
        $photoId = $this->actingAs($user, 'sanctum')
            ->postJson("/api/imports/{$child->id}/photos/{$first->uuid}/complete", importPhotoPayload())
            ->assertCreated()->json('data.id');
        $usage = (int) StorageUsage::global()->used_bytes;

        $second = importIntent($this, $user);
        $this->actingAs($user, 'sanctum')
            ->postJson("/api/imports/{$child->id}/photos/{$second->uuid}/complete", importPhotoPayload())
            ->assertOk()
            ->assertJsonPath('data.id', $photoId);

        expect(Photo::count())->toBe(1)
            ->and(UploadIntent::count())->toBe(0)
            ->and($this->disk->exists($second->original_path))->toBeFalse()
            ->and($this->disk->exists($first->original_path))->toBeTrue()
            ->and((int) StorageUsage::global()->used_bytes)->toBe($usage);
    });

    it('cannot reserve upload capacity past the quota', function () {
        [$user] = importedAlbum($this);
        config(['avapeek.storage.limit_bytes' => 1000]);

        $this->actingAs($user, 'sanctum')
            ->postJson('/api/photos/upload-intent', ['original_bytes' => 1000, 'thumbnail_bytes' => 100, 'original_mime' => 'image/jpeg'])
            ->assertStatus(413);
    });
});

describe('POST /api/imports/{child}/comments', function () {
    it('imports comments as the importer with the original time and encrypted original author', function () {
        [$user, $child] = importedAlbum($this);
        $photoId = proxyImport($this, $user, $child)->assertCreated()->json('data.id');
        $payload = importCommentPayload();

        $this->actingAs($user, 'sanctum')
            ->postJson("/api/imports/{$child->id}/comments", ['comments' => [$payload]])
            ->assertOk()
            ->assertJsonPath('data.imported', 1);

        $comment = Comment::sole();
        expect($comment->photo_id)->toBe($photoId)
            ->and($comment->user_id)->toBe($user->id)
            ->and($comment->body_encrypted)->toBe($payload['body_encrypted'])
            ->and($comment->original_author_enc)->toBe($payload['original_author_enc'])
            ->and($comment->iv_original_author)->toBe($payload['iv_original_author'])
            ->and($comment->created_at->toIso8601String())->toBe('2021-05-01T12:00:00+00:00');

        $listed = $this->actingAs($user, 'sanctum')->getJson("/api/photos/{$photoId}/comments")->assertOk()->json('data.0');
        expect($listed['original_author_enc'])->toBe($payload['original_author_enc'])
            ->and($listed['iv_original_author'])->toBe($payload['iv_original_author']);
    });

    it('skips comments that were already imported', function () {
        [$user, $child] = importedAlbum($this);
        proxyImport($this, $user, $child)->assertCreated();
        $batch = ['comments' => [importCommentPayload(), importCommentPayload(['ref' => 'c2'])]];

        $this->actingAs($user, 'sanctum')->postJson("/api/imports/{$child->id}/comments", $batch)->assertJsonPath('data.imported', 2);
        $this->actingAs($user, 'sanctum')->postJson("/api/imports/{$child->id}/comments", $batch)
            ->assertOk()
            ->assertJsonPath('data.imported', 0)
            ->assertJsonPath('data.skipped', 2);

        expect(Comment::count())->toBe(2);
    });

    it('rejects comments for photos not imported into this album', function () {
        [$user, $child] = importedAlbum($this);
        [$otherUser, $otherChild] = importedAlbum($this);
        proxyImport($this, $otherUser, $otherChild)->assertCreated();

        $this->actingAs($user, 'sanctum')
            ->postJson("/api/imports/{$child->id}/comments", ['comments' => [importCommentPayload()]])
            ->assertUnprocessable();

        expect(Comment::count())->toBe(0);
    });

    it('accepts ciphertext only', function (array $bad) {
        [$user, $child] = importedAlbum($this);
        proxyImport($this, $user, $child)->assertCreated();

        $this->actingAs($user, 'sanctum')
            ->postJson("/api/imports/{$child->id}/comments", ['comments' => [importCommentPayload($bad)]])
            ->assertUnprocessable();

        expect(Comment::count())->toBe(0);
    })->with([
        'plaintext body' => [['body' => 'So cute!']],
        'plaintext author' => [['author_name' => 'Grandma']],
        'body that is not base64' => [['body_encrypted' => 'So cute!']],
        'author that is not base64' => [['original_author_enc' => 'Grandma Jo']],
        'iv that is not hex' => [['iv_body' => str_repeat('z', 32)]],
    ]);
});

describe('GET /api/imports/{child}', function () {
    it('reports imported photo refs with their imported comment counts', function () {
        [$user, $child] = importedAlbum($this);
        proxyImport($this, $user, $child)->assertCreated();
        proxyImport($this, $user, $child, ['import_ref' => 'p2'])->assertCreated();
        $this->actingAs($user, 'sanctum')->postJson("/api/imports/{$child->id}/comments", ['comments' => [
            importCommentPayload(), importCommentPayload(['ref' => 'c2']),
        ]])->assertOk();

        $state = $this->actingAs($user, 'sanctum')->getJson("/api/imports/{$child->id}")->assertOk()->json('data');

        expect(collect($state['photos'])->mapWithKeys(fn ($p) => [$p['ref'] => $p['comment_count']])->all())
            ->toBe(['p1' => 2, 'p2' => 0])
            ->and(collect($state['tags'])->pluck('ref')->all())->toBe(['t1', 't2'])
            ->and($state['child']['id'])->toBe($child->id);
    });
});
