<?php

namespace App\Http\Requests;

use App\Rules\Base64Bytes;

/**
 * An archived photo re-uploaded into an imported album. Same metadata as a normal
 * upload, but the single target child comes from the route and its PEK wrap is the
 * archive's (still valid: the archive restores the same child DEK). Every encrypted
 * field must look like ciphertext, and the archive ref makes a re-run idempotent.
 */
class ImportPhotoRequest extends PhotoMetadataRequest
{
    /**
     * @return array<string, array<int, mixed>>
     */
    protected function metadataRules(): array
    {
        $rules = parent::metadataRules();
        unset($rules['children']);

        $hexIv = 'regex:'.ImportAlbumRequest::HEX_IV_PATTERN;
        $base64 = 'regex:'.ImportAlbumRequest::BASE64_PATTERN;

        return array_merge($rules, [
            'iv' => ['required', 'string', $hexIv],
            'iv_thumbnail' => ['required', 'string', $hexIv],
            'exif_encrypted' => ['nullable', 'string', 'max:200000', $base64],
            'iv_exif' => ['nullable', 'required_with:exif_encrypted', 'string', $hexIv],
            'name_encrypted' => ['nullable', 'string', 'max:1024', $base64],
            'iv_name' => ['nullable', 'required_with:name_encrypted', 'string', $hexIv],
            'lqip_encrypted' => ['nullable', 'string', 'max:200000', $base64],
            'iv_lqip' => ['nullable', 'required_with:lqip_encrypted', 'string', $hexIv],
            'import_ref' => ['required', 'string', 'regex:'.ImportAlbumRequest::REF_PATTERN],
            'encrypted_pek' => ['required', 'string', new Base64Bytes(48)],
            'iv_pek' => ['required', 'string', new Base64Bytes(12)],
            'created_at' => ['nullable', 'date', 'before_or_equal:'.now()->addDay()->toIso8601String()],
            'children' => ['prohibited'],
            'name' => ['prohibited'],
            'exif' => ['prohibited'],
        ]);
    }
}
