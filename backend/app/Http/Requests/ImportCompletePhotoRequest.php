<?php

namespace App\Http\Requests;

/**
 * Import metadata for a direct upload whose blobs are already in storage.
 */
class ImportCompletePhotoRequest extends ImportPhotoRequest
{
    /**
     * @return array<string, array<int, mixed>>
     */
    protected function extraRules(): array
    {
        return [];
    }
}
