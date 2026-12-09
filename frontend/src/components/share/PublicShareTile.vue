<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { ImageOff } from '@lucide/vue'
import { useMotionPolicy } from '@/composables/useMotionPolicy'
import type { PublicSharePhoto } from '@/services/publicShare'

/**
 * One tile of the public share grid: decrypts its LQIP (blurred) and thumbnail once it
 * comes near the viewport, then plays the usual blur-up motion.
 */
const props = defineProps<{
  photo: PublicSharePhoto
  label: string
  loadThumbnail: (photo: PublicSharePhoto) => Promise<string>
  loadLqip: (photo: PublicSharePhoto) => Promise<string | null>
}>()

const emit = defineEmits<{ open: [] }>()

const el = ref<HTMLElement | null>(null)
const lqip = ref<string | null>(null)
const thumbnail = ref<string | null>(null)
const failed = ref(false)
const motionClass = ref('')
const { resolve } = useMotionPolicy()
let observer: IntersectionObserver | null = null
let startedAt = 0

async function start() {
  observer?.disconnect()
  observer = null
  startedAt = performance.now()
  void props
    .loadLqip(props.photo)
    .then((url) => (lqip.value = url))
    .catch(() => undefined)
  try {
    thumbnail.value = await props.loadThumbnail(props.photo)
  } catch {
    failed.value = true
  }
}

onMounted(() => {
  if (typeof IntersectionObserver === 'undefined' || !el.value) {
    void start()
    return
  }
  observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void start()
    },
    { rootMargin: '300px 0px' },
  )
  observer.observe(el.value)
})

onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <button
    ref="el"
    type="button"
    class="tile u-focus-ring"
    :aria-label="label"
    data-test="share-tile"
    @click="emit('open')"
  >
    <img v-if="lqip && !thumbnail" :src="lqip" class="tile__img tile__img--lqip" alt="" />
    <img
      v-if="thumbnail"
      :src="thumbnail"
      class="tile__img"
      :class="motionClass"
      alt=""
      @load="motionClass = resolve(startedAt)"
    />
    <div v-else-if="failed" class="tile__failed" aria-hidden="true"><ImageOff :size="24" /></div>
    <div v-else-if="!lqip" class="tile__placeholder" aria-hidden="true" />
  </button>
</template>

<style scoped>
.tile {
  position: relative;
  display: block;
  width: 100%;
  aspect-ratio: 1;
  border: 0;
  padding: 0;
  border-radius: var(--radius-photo);
  overflow: hidden;
  background: var(--color-surface-2);
  cursor: pointer;
}

.tile__img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.tile__img--lqip {
  filter: blur(14px);
  transform: scale(1.1);
}

.tile__placeholder {
  position: absolute;
  inset: 0;
  animation: pulse 1.5s ease-in-out infinite;
  background: var(--color-surface-2);
}

.tile__failed {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-ink-soft);
}

@media (prefers-reduced-motion: reduce) {
  .tile__placeholder {
    animation: none;
  }
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.5;
  }
}
</style>
