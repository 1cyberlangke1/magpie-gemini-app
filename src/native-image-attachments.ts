import { resolveNativeImageAttachments } from './gateway/image-upload.ts';
import type { ImageBlobCacheEntry } from './gateway/image-upload.ts';
import type { CollectedImage } from './image-input.ts';
import type { NativeDirectProvider } from './native-provider.ts';

// Input: provider with blob cache/upload fn, account, token, collected images.
// Output: native attachments + used cache keys. Expected: delegates to gateway resolver with provider's cache/uploader.
export async function resolveProviderImageAttachments(provider: NativeDirectProvider, accountId: string, token: string, images: CollectedImage[], { signal, timeoutMs, bypassCache = false }: { signal?: AbortSignal | null | undefined; timeoutMs?: number | undefined; bypassCache?: boolean } = {}): Promise<{ attachments: ImageBlobCacheEntry[]; usedCachedKeys: string[] }> {
  return await resolveNativeImageAttachments(token, images, {
    accountId,
    blobCache: provider.blobCache,
    bypassCache,
    uploadImages: provider.uploadImages,
    signal,
    timeoutMs,
    maxUploadTimeoutMs: 180_000,
  });
}
