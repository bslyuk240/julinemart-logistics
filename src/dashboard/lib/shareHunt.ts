// Same behaviour as the storefront's src/lib/campaigns/share-hunt.ts.

/** What a shared hunt post says: the staff message, then the join link. */
export function huntShareText(message: string | null | undefined, url: string): string {
  const body = (message ?? '').trim();
  return `${body ? `${body}\n\n` : ''}Join the hunt: ${url}`;
}

/** Fetch the reward photo ahead of the click: iOS only shares inside the tap itself. */
export async function loadHuntShareImage(imageUrl: string): Promise<File | null> {
  try {
    const res = await fetch(imageUrl);
    if (!res.ok) return null;
    const blob = await res.blob();
    const ext = blob.type.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';
    return new File([blob], `treasure-hunt.${ext}`, { type: blob.type || 'image/jpeg' });
  } catch {
    return null;
  }
}

/** Photo + message via the share sheet; text only where files can't be shared; else copied. */
export async function shareHunt(text: string, image: File | null): Promise<'shared' | 'copied' | 'cancelled'> {
  try {
    if (image && navigator.canShare?.({ files: [image] })) {
      await navigator.share({ files: [image], text });
      return 'shared';
    }
    if (navigator.share) {
      await navigator.share({ text });
      return 'shared';
    }
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return 'cancelled';
  }
  await navigator.clipboard.writeText(text);
  return 'copied';
}
