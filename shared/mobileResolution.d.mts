export interface MobileControllerDisplaySpec {
  isMobile: boolean
  isPhone: boolean
  orientation: 'landscape' | 'portrait'
  aspect: number
  hiDPI: boolean
  logicalWidth: number
  logicalHeight: number
  pixelWidth: number
  pixelHeight: number
}

export function isMobileViewport(width: number, height: number, coarsePointer?: boolean): boolean

export function computeMobileControllerDisplaySpec(opts?: {
  cssWidth?: number
  cssHeight?: number
  dpr?: number
  hiDPI?: boolean
  coarsePointer?: boolean
  /** Display-size step: 0.889 / 1 / 1.2 → a phone's short side is 480 / 540 / 648 pt. Defaults to 1. */
  sizeFactor?: number
}): MobileControllerDisplaySpec

export function pickClosestDisplayMode<T extends { width: number; height: number }>(
  modes: T[],
  targetWidth: number,
  targetHeight: number
): T | null
