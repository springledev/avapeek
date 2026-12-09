<?php

namespace App\Http\Requests;

use Illuminate\Foundation\Http\FormRequest;

/**
 * A batch of archived comments for photos already imported into the album. Bodies
 * stay PEK ciphertext; the original author's name is ciphertext under the child DEK.
 */
class ImportCommentsRequest extends FormRequest
{
    public const MAX_COMMENTS = 200;

    public function authorize(): bool
    {
        return true;
    }

    /**
     * @return array<string, array<int, mixed>>
     */
    public function rules(): array
    {
        $ref = 'regex:'.ImportAlbumRequest::REF_PATTERN;
        $hexIv = 'regex:'.ImportAlbumRequest::HEX_IV_PATTERN;
        $base64 = 'regex:'.ImportAlbumRequest::BASE64_PATTERN;

        return [
            'comments' => ['required', 'array', 'min:1', 'max:'.self::MAX_COMMENTS],
            'comments.*' => ['required', 'array'],
            'comments.*.photo_ref' => ['required', 'string', $ref],
            'comments.*.ref' => ['required', 'string', $ref],
            'comments.*.body_encrypted' => ['required', 'string', 'max:100000', $base64],
            'comments.*.iv_body' => ['required', 'string', $hexIv],
            'comments.*.created_at' => ['required', 'date', 'before_or_equal:'.now()->addDay()->toIso8601String()],
            'comments.*.original_author_enc' => ['nullable', 'string', 'max:1024', $base64],
            'comments.*.iv_original_author' => ['nullable', 'required_with:comments.*.original_author_enc', 'string', $hexIv],
            'comments.*.body' => ['prohibited'],
            'comments.*.author_name' => ['prohibited'],
        ];
    }
}
