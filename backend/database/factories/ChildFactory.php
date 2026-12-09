<?php

namespace Database\Factories;

use App\Models\Child;
use App\Models\User;
use Illuminate\Database\Eloquent\Factories\Factory;
use Illuminate\Support\Str;

/**
 * @extends Factory<Child>
 */
class ChildFactory extends Factory
{
    public function definition(): array
    {
        return [
            'name_enc' => base64_encode(random_bytes(24)),
            'iv_name' => bin2hex(random_bytes(16)),
            'slug' => Str::lower(Str::random(10)),
            'birth_date_enc' => null,
            'iv_birth_date' => null,
            'avatar_color' => fake()->hexColor(),
            'created_by' => User::factory(),
        ];
    }
}
