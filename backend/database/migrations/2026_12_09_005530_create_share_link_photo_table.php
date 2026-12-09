<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    /**
     * Each photo's PEK wrapped under the link key. A deleted photo or link drops its rows.
     */
    public function up(): void
    {
        Schema::create('share_link_photo', function (Blueprint $table) {
            $table->foreignId('share_link_id')->constrained('share_links')->cascadeOnDelete();
            $table->foreignId('photo_id')->constrained('photos')->cascadeOnDelete();
            $table->text('encrypted_pek');
            $table->string('iv_pek', 32);

            $table->primary(['share_link_id', 'photo_id']);
            $table->index('photo_id');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('share_link_photo');
    }
};
