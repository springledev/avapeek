<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Http\Requests\ImportAlbumRequest;
use App\Http\Requests\ImportCommentsRequest;
use App\Models\Child;
use App\Models\ChildUser;
use App\Models\Comment;
use App\Models\EncryptionKey;
use App\Models\Tag;
use App\Models\User;
use App\Services\QuotaService;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Http\JsonResponse;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;

/**
 * Import of an encrypted `.avapeek` album archive. The server only ever sees the
 * archive's ciphertext: the child DEK arrives wrapped with the importer's KEK, and
 * names, tags, photos and comments stay encrypted exactly as they were exported.
 * Photos go through the normal upload path (PhotoController import endpoints).
 */
class AlbumImportController extends Controller
{
    public function __construct(protected QuotaService $quotaService) {}

    /**
     * Create the album (child, owner membership, the importer's wrapped DEK and tags) in one
     * transaction. Re-sending the same archive id resumes the album created earlier instead.
     */
    public function store(ImportAlbumRequest $request): JsonResponse
    {
        $validated = $request->validated();
        $user = $request->user();

        if (isset($validated['total_bytes']) && ! $this->quotaService->checkQuota((int) $validated['total_bytes'])) {
            return response()->json(['message' => 'Storage quota exceeded.'], 413);
        }

        $existing = $this->existingImport($user, $validated['archive_id']);
        if ($existing !== null) {
            return $this->resume($existing, $user, $validated['tags']);
        }

        try {
            $child = DB::transaction(fn (): Child => $this->createAlbum($user, $validated));
        } catch (UniqueConstraintViolationException $e) {
            // A parallel request created the album for this archive first.
            $existing = $this->existingImport($user, $validated['archive_id']);
            if ($existing === null) {
                throw $e;
            }

            return $this->resume($existing, $user, $validated['tags']);
        }

        return response()->json(['data' => $this->state($child)], 201);
    }

    /**
     * What is already imported, so an interrupted import can continue where it stopped.
     */
    public function show(Child $child): JsonResponse
    {
        if ($child->import_archive_id === null) {
            return $this->notImportResponse();
        }

        return response()->json(['data' => $this->state($child)]);
    }

    /**
     * Archived comments for photos already imported into the album. The importer becomes the
     * comment's user; the original author's name stays ciphertext under the child DEK.
     * Comments already imported (same photo and ref) are skipped.
     */
    public function comments(ImportCommentsRequest $request, Child $child): JsonResponse
    {
        if ($child->import_archive_id === null) {
            return $this->notImportResponse();
        }

        $comments = $request->validated()['comments'];
        $photoRefs = array_values(array_unique(array_column($comments, 'photo_ref')));

        $photoIds = DB::table('child_photo')
            ->where('child_id', $child->id)
            ->whereIn('import_ref', $photoRefs)
            ->pluck('photo_id', 'import_ref');

        if ($photoIds->count() !== count($photoRefs)) {
            return response()->json(['message' => 'One or more photos have not been imported yet.'], 422);
        }

        $userId = $request->user()->id;
        $now = now();
        $rows = array_map(fn (array $comment): array => [
            'photo_id' => $photoIds[$comment['photo_ref']],
            'user_id' => $userId,
            'body_encrypted' => $comment['body_encrypted'],
            'iv_body' => $comment['iv_body'],
            'import_ref' => $comment['ref'],
            'original_author_enc' => $comment['original_author_enc'] ?? null,
            'iv_original_author' => $comment['iv_original_author'] ?? null,
            'created_at' => Carbon::parse($comment['created_at'])->utc(),
            'updated_at' => $now,
        ], $comments);

        // Raw insert: idempotent on (photo_id, import_ref), and no "new comment" pushes for history.
        $imported = Comment::query()->insertOrIgnore($rows);

        return response()->json([
            'data' => [
                'imported' => $imported,
                'skipped' => count($rows) - $imported,
            ],
        ]);
    }

    /**
     * @param  array<string, mixed>  $validated
     */
    private function createAlbum(User $user, array $validated): Child
    {
        $child = Child::create([
            'name_enc' => $validated['name_enc'],
            'iv_name' => $validated['iv_name'],
            'slug' => Child::generateUniqueSlug(),
            'birth_date_enc' => $validated['birth_date_enc'] ?? null,
            'iv_birth_date' => $validated['iv_birth_date'] ?? null,
            'avatar_color' => $validated['avatar_color'] ?? null,
            'created_by' => $user->id,
            'import_archive_id' => $validated['archive_id'],
        ]);

        if ($child->avatar_color === null) {
            $child->update(['avatar_color' => Child::paletteColorFor($child->id)]);
        }

        ChildUser::create([
            'child_id' => $child->id,
            'user_id' => $user->id,
            'role' => 'owner',
            'relationship' => 'parent',
        ]);

        EncryptionKey::create([
            'child_id' => $child->id,
            'user_id' => $user->id,
            'encrypted_dek' => $validated['wrapped_dek'],
            'wrap_type' => EncryptionKey::WRAP_KEK,
            'key_version' => 1,
        ]);

        $this->createMissingTags($child, $user, $validated['tags']);

        return $child;
    }

    private function existingImport(User $user, string $archiveId): ?Child
    {
        return Child::where('created_by', $user->id)
            ->where('import_archive_id', $archiveId)
            ->first();
    }

    /**
     * @param  array<int, array{ref: string, name_encrypted: string, iv_name: string}>  $tags
     */
    private function resume(Child $child, User $user, array $tags): JsonResponse
    {
        $isOwner = $user->children()
            ->where('child_id', $child->id)
            ->wherePivot('role', 'owner')
            ->exists();

        if (! $isOwner) {
            return response()->json(['message' => 'This archive was already imported into an album you no longer own.'], 409);
        }

        DB::transaction(function () use ($child, $user, $tags): void {
            Child::whereKey($child->id)->lockForUpdate()->first();
            $this->createMissingTags($child, $user, $tags);
        });

        return response()->json(['data' => $this->state($child)]);
    }

    /**
     * Adds archive tags not created yet, within the per-child tag cap.
     *
     * @param  array<int, array{ref: string, name_encrypted: string, iv_name: string}>  $tags
     */
    private function createMissingTags(Child $child, User $user, array $tags): void
    {
        $known = Tag::where('child_id', $child->id)->whereNotNull('import_ref')->pluck('import_ref')->flip();
        $room = Tag::MAX_PER_CHILD - Tag::where('child_id', $child->id)->count();

        foreach ($tags as $tag) {
            if (isset($known[$tag['ref']]) || $room <= 0) {
                continue;
            }

            Tag::create([
                'child_id' => $child->id,
                'created_by' => $user->id,
                'name_encrypted' => $tag['name_encrypted'],
                'iv_name' => $tag['iv_name'],
                'import_ref' => $tag['ref'],
            ]);
            $room--;
        }
    }

    /**
     * Opaque ids only: the album, its tag refs and which photo refs (with how many of their
     * comments) are already in. No ciphertext beyond the child's own encrypted details.
     *
     * @return array<string, mixed>
     */
    private function state(Child $child): array
    {
        $commentCounts = DB::table('comments')
            ->join('child_photo', 'child_photo.photo_id', '=', 'comments.photo_id')
            ->where('child_photo.child_id', $child->id)
            ->whereNotNull('comments.import_ref')
            ->groupBy('comments.photo_id')
            ->selectRaw('comments.photo_id, count(*) as aggregate')
            ->pluck('aggregate', 'photo_id');

        $photos = DB::table('child_photo')
            ->where('child_id', $child->id)
            ->whereNotNull('import_ref')
            ->orderBy('photo_id')
            ->get(['photo_id', 'import_ref'])
            ->map(fn (object $row): array => [
                'ref' => $row->import_ref,
                'photo_id' => (int) $row->photo_id,
                'comment_count' => (int) ($commentCounts[$row->photo_id] ?? 0),
            ]);

        return [
            'child' => [
                'id' => $child->id,
                'slug' => $child->slug,
                'name_enc' => $child->name_enc,
                'iv_name' => $child->iv_name,
                'birth_date_enc' => $child->birth_date_enc,
                'iv_birth_date' => $child->iv_birth_date,
                'avatar_color' => $child->avatar_color,
                'role' => 'owner',
                'archive_id' => $child->import_archive_id,
            ],
            'tags' => Tag::where('child_id', $child->id)
                ->whereNotNull('import_ref')
                ->orderBy('id')
                ->get(['id', 'import_ref'])
                ->map(fn (Tag $tag): array => ['ref' => $tag->import_ref, 'id' => $tag->id])
                ->values(),
            'photos' => $photos->values(),
        ];
    }

    private function notImportResponse(): JsonResponse
    {
        return response()->json(['message' => 'This album was not created by an import.'], 409);
    }
}
