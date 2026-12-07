/**
 * Shared mobile viewport detection, HiDPI virtual-display resolution sizing,
 * and closest host display-mode matching for cross-device remote control.
 */

export function isMobileViewport(width, height, coarsePointer = false) {
  const w = Math.max(0, Number(width) || 0)
  const h = Math.max(0, Number(height) || 0)
  const shortSide = Math.min(w, h)
  if (shortSide <= 0) return false
  return shortSide < 600 || (Boolean(coarsePointer) && shortSide < 900)
}

export function computeMobileControllerDisplaySpec({
  cssWidth,
  cssHeight,
  dpr = 1,
  hiDPI = true,
  coarsePointer = false,
  sizeFactor = 1,
} = {}) {
  // Display-size step shared with the iOS controller and the wireless second screen: 0.889 / 1 / 1.2 give a phone
  // 480 / 540 / 648 pt on its short side (larger text / default / more space). 1 keeps the original sizing.
  const factor = Math.min(2, Math.max(0.5, Number(sizeFactor) || 1))
  const cssW = Math.max(320, Math.round(Number(cssWidth) || 0) || 1280)
  const cssH = Math.max(320, Math.round(Number(cssHeight) || 0) || 720)
  const safeDpr = Math.max(1, Number(dpr) || 1)
  const shortCss = Math.min(cssW, cssH)
  const longCss = Math.max(cssW, cssH)
  const isLandscape = cssW >= cssH
  const orientation = isLandscape ? 'landscape' : 'portrait'
  const aspect = longCss / Math.max(1, shortCss)
  const isPhone = shortCss < 520
  const isTablet = !isPhone && shortCss < 900
  const isMobile = isPhone || shortCss < 600 || (Boolean(coarsePointer) && shortCss < 900)
  const effectiveHiDPI = Boolean(hiDPI && safeDpr >= 1.5)

  if (!isPhone && !isTablet) {
    const logicalWidth = Math.max(320, Math.min(3840, cssW & ~1))
    const logicalHeight = Math.max(240, Math.min(2400, cssH & ~1))
    const pixelWidth = Math.max(320, Math.min(3840, Math.round(cssW * safeDpr) & ~1))
    const pixelHeight = Math.max(240, Math.min(2400, Math.round(cssH * safeDpr) & ~1))
    return {
      isMobile,
      isPhone: false,
      orientation,
      aspect,
      hiDPI: effectiveHiDPI,
      logicalWidth,
      logicalHeight,
      pixelWidth,
      pixelHeight,
    }
  }

  const minShort = Math.min(540, Math.round(540 * factor) & ~1)
  let shortLogical = isPhone
    ? Math.round(540 * factor) & ~1
    : Math.max(600, Math.min(1200, Math.round(shortCss * factor) & ~1))
  let longLogical = Math.round(shortLogical * aspect) & ~1
  if (longLogical > 2048) {
    longLogical = 2048
    shortLogical = Math.max(minShort, Math.round(longLogical / aspect) & ~1)
  }
  shortLogical = Math.max(minShort, shortLogical & ~1)
  longLogical = Math.max(minShort, longLogical & ~1)

  const logicalWidth = (isLandscape ? longLogical : shortLogical) & ~1
  const logicalHeight = (isLandscape ? shortLogical : longLogical) & ~1
  const scale = effectiveHiDPI ? 2 : 1
  const pixelWidth = Math.min(3840, (logicalWidth * scale) & ~1)
  const pixelHeight = Math.min(2400, (logicalHeight * scale) & ~1)

  return {
    isMobile: isMobile || isTablet,
    isPhone,
    orientation,
    aspect,
    hiDPI: effectiveHiDPI,
    logicalWidth,
    logicalHeight,
    pixelWidth,
    pixelHeight,
  }
}

export function pickClosestDisplayMode(modes, targetWidth, targetHeight) {
  if (!Array.isArray(modes) || modes.length === 0) return null
  const tw = Math.max(1, Number(targetWidth) || 1920)
  const th = Math.max(1, Number(targetHeight) || 1080)
  const targetAspect = tw / th
  const targetArea = tw * th

  let best = null
  let bestScore = Infinity
  for (const mode of modes) {
    const mw = Number(mode?.width || 0)
    const mh = Number(mode?.height || 0)
    if (mw <= 0 || mh <= 0) continue
    const score =
      Math.abs(mw / mh - targetAspect) * 10 +
      Math.abs(mw * mh - targetArea) / Math.max(targetArea, 1)
    if (score < bestScore) {
      bestScore = score
      best = mode
    }
  }
  return best
}
