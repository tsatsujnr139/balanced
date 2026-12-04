import { requireOptionalNativeModule } from "expo";

import type { CaptureImage } from "./capture-context";

interface SharingModule {
  getSharedPayloads: () => unknown[];
}

/** How many capture screens are mounted and taking shares. */
let openCaptureScreens = 0;

/** Marks a capture screen as open; returns a function that marks it closed. */
export const markCaptureOpen = (): (() => void) => {
  openCaptureScreens += 1;
  return () => {
    openCaptureScreens -= 1;
  };
};

/**
 * Whether something shared from the share sheet is waiting and no capture
 * screen is open to take it, e.g. because the app lock screen was showing
 * when the share opened the app and the link to the capture screen was lost.
 */
export const hasUntakenShare = (): boolean => {
  if (openCaptureScreens > 0) {
    return false;
  }
  try {
    const sharing = requireOptionalNativeModule<SharingModule>("ExpoSharing");
    return (sharing?.getSharedPayloads().length ?? 0) > 0;
  } catch {
    return false;
  }
};

export interface IncomingShare {
  images: CaptureImage[];
  text: string;
}

/**
 * Takes screenshots and text shared to the app from the share sheet, once.
 * Builds without the share extension (before expo-sharing) return null.
 */
export const takeIncomingShare = async (): Promise<IncomingShare | null> => {
  if (!requireOptionalNativeModule("ExpoSharing")) {
    return null;
  }
  // Loaded lazily so older builds never evaluate the missing native module.
  const Sharing = await import("expo-sharing");
  if (Sharing.getSharedPayloads().length === 0) {
    return null;
  }
  const payloads = await Sharing.getResolvedSharedPayloadsAsync();
  Sharing.clearSharedPayloads();

  const images: CaptureImage[] = [];
  const texts: string[] = [];
  for (const payload of payloads) {
    if (payload.contentType === "image" && payload.contentUri) {
      images.push({
        mimeType: payload.contentMimeType ?? undefined,
        name:
          payload.originalName ?? `shared-${Date.now()}-${images.length}.png`,
        uri: payload.contentUri,
      });
    } else if (payload.shareType === "text" && payload.value.trim()) {
      texts.push(payload.value.trim());
    }
  }
  return { images, text: texts.join("\n\n") };
};
