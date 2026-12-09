<?php

namespace App\Http\Requests;

use App\Http\Controllers\Api\ChildController;
use App\Models\Tag;
use App\Rules\Base64Bytes;
use Illuminate\Foundation\Http\FormRequest;

/**
 * Creates (or resumes) the album an encrypted archive is imported into. Everything
 * describing the child arrives as ciphertext under the child DEK, which itself
 * arrives wrapped with the importer's KEK. Plaintext fields are refused outright.
 */
class ImportAlbumRequest extends FormRequest
{
    public const REF_PATTERN = '/^[A-Za-z0-9_-]{1,64}$/';

    public const BASE64_PATTERN = '/^[A-Za-z0-9+\/]+={0,2}$/';

    public const HEX_IV_PATTERN = '/^[0-9a-f]{32}$/i';

    public function authorize(): bool
    {
        return true;
    }

    /**
     * @return array<string, array<int, mixed>>
     */
    public function rules(): array
    {
        return array_merge(ChildController::encryptedDetailRules(), [
            'archive_id' => ['required', 'uuid'],
            'avatar_color' => ['nullable', 'string', 'regex:/^#[0-9A-Fa-f]{6}$/'],
            // AES-GCM wrap of a 32-byte DEK: 12-byte IV + 32 bytes + 16-byte tag.
            'wrapped_dek' => ['required', 'string', new Base64Bytes(60)],
            'total_bytes' => ['nullable', 'integer', 'min:0'],
            'tags' => ['present', 'array', 'max:'.Tag::MAX_PER_CHILD],
            'tags.*' => ['required', 'array'],
            'tags.*.ref' => ['required', 'string', 'distinct', 'regex:'.self::REF_PATTERN],
            'tags.*.name_encrypted' => ['required', 'string', 'max:512', 'regex:'.self::BASE64_PATTERN],
            'tags.*.iv_name' => ['required', 'string', 'regex:'.self::HEX_IV_PATTERN],
            'tags.*.name' => ['prohibited'],
            'name' => ['prohibited'],
            'birth_date' => ['prohibited'],
            'dek' => ['prohibited'],
        ]);
    }
}
