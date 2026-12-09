<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Photo;
use App\Models\ShareLink;
use App\Services\StorageService;
use Illuminate\Http\JsonResponse;
use Illuminate\Support\Facades\DB;

/**
 * Unauthenticated, view-only access to the photos of one share link.
 *
 * Unknown, revoked and expired tokens, and photos outside the link, all answer 404.
 * Photos are addressed by uuid and only ever looked up through the link, never by
 * route model binding. Responses carry ciphertext, link-key PEK wraps and presigned
 * storage URLs only: no child, uploader, comment, tag or EXIF data.
 */
class PublicShareController extends Controller
{
    public const PER_PAGE = 60;

    private const THUMBNAIL_URL_MINUTES = 30;

    private const ORIGINAL_URL_MINUTES = 10;

    public function __construct(protected StorageService $storageService) {}

    public function show(string $token): JsonResponse
    {
        $link = ShareLink::findUsableByToken($token) ?? abort(404);

        $photos = $link->visiblePhotos()
            ->orderByDesc('photos.taken_at')
            ->orderByDesc('photos.created_at')
            ->orderByDesc('photos.id')
            ->paginate(self::PER_PAGE);

        if ($photos->currentPage() === 1) {
            DB::table('share_links')->where('id', $link->id)->increment('view_count');
        }

        return response()->json([
            'data' => $photos->getCollection()->map(fn (Photo $photo) => $this->formatPhoto($photo))->values(),
            'link' => [
                'expires_at' => $link->expires_at?->toISOString(),
            ],
            'meta' => [
                'current_page' => $photos->currentPage(),
                'last_page' => $photos->lastPage(),
                'per_page' => $photos->perPage(),
                'total' => $photos->total(),
            ],
        ]);
    }

    public function original(string $token, string $photo): JsonResponse
    {
        $link = ShareLink::findUsableByToken($token) ?? abort(404);

        $found = $link->visiblePhotos()->where('photos.uuid', $photo)->first() ?? abort(404);

        return response()->json([
            'data' => [
                'presigned_url' => $this->storageService->presignedUrl($found->original_path, self::ORIGINAL_URL_MINUTES),
            ],
        ]);
    }

    /**
     * @return array<string, mixed>
     */
    private function formatPhoto(Photo $photo): array
    {
        return [
            'id' => $photo->uuid,
            'encrypted_pek' => $photo->pivot->encrypted_pek,
            'iv_pek' => $photo->pivot->iv_pek,
            'iv_thumbnail' => $photo->iv_thumbnail,
            'iv_original' => $photo->iv_original,
            'lqip' => $photo->lqip_encrypted,
            'iv_lqip' => $photo->iv_lqip,
            'original_mime' => $photo->original_mime,
            'size_bytes' => $photo->size_bytes,
            'width' => $photo->width,
            'height' => $photo->height,
            'name_encrypted' => $photo->name_encrypted,
            'iv_name' => $photo->iv_name,
            'taken_at' => $photo->taken_at?->toISOString(),
            'thumbnail_url' => $this->storageService->presignedUrl($photo->thumbnail_path, self::THUMBNAIL_URL_MINUTES),
        ];
    }
}
