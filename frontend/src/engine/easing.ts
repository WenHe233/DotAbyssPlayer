/**
 * Exact easing, PosMoveType, quadratic Bézier ArcMove, and 3D projectile MoveThrow math
 * reverse-engineered from `Project.Novel.NovelCommandUtility::MoveValueUpdate`,
 * `NovelDotObjectComponentBase::CalRoute`, and `NovelDotPrefabComponent::UpdateMoveThrow`.
 */

export type PosMoveType =
  | 'NONE'
  | 'SET'
  | 'ADD'
  | 'LINEAR'
  | 'LINEARTARGET'
  | 'EASEIN'
  | 'EASEINTARGET'
  | 'EASEOUT'
  | 'EASEOUTTARGET'
  | 'EASEINOUT'
  | 'EASEINOUTTARGET';

export type DotArcMoveType = 'XY' | 'YZ' | 'ZX';

export function parsePosMoveType(raw: string | undefined, fallback: PosMoveType = 'LINEARTARGET'): PosMoveType {
  if (!raw) return fallback;
  const u = raw.trim().toUpperCase().replace(/[_\s-]/g, '');
  switch (u) {
    case 'NONE':
      return 'NONE';
    case 'SET':
      return 'SET';
    case 'ADD':
      return 'ADD';
    case 'LINEAR':
      return 'LINEAR';
    case 'LINEARTARGET':
      return 'LINEARTARGET';
    case 'EASEIN':
    case 'EASEINQUAD':
      return 'EASEIN';
    case 'EASEINTARGET':
      return 'EASEINTARGET';
    case 'EASEOUT':
    case 'EASEOUTQUAD':
      return 'EASEOUT';
    case 'EASEOUTTARGET':
      return 'EASEOUTTARGET';
    case 'EASEINOUT':
      return 'EASEINOUT';
    case 'EASEINOUTTARGET':
      return 'EASEINOUTTARGET';
    default:
      return fallback;
  }
}

export function isRelativePosMove(moveType: PosMoveType): boolean {
  return (
    moveType === 'ADD' ||
    moveType === 'LINEAR' ||
    moveType === 'EASEIN' ||
    moveType === 'EASEOUT' ||
    moveType === 'EASEINOUT'
  );
}

export function clamp01(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return t;
}

export function easeFactor(moveType: PosMoveType, progress: number): number {
  const t = clamp01(progress);
  switch (moveType) {
    case 'EASEIN':
    case 'EASEINTARGET':
      return t * t;
    case 'EASEOUT':
    case 'EASEOUTTARGET':
      return t * (2 - t);
    case 'EASEINOUT':
    case 'EASEINOUTTARGET':
      return t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;
    case 'SET':
    case 'ADD':
      return 1;
    case 'NONE':
      return 0;
    case 'LINEAR':
    case 'LINEARTARGET':
    default:
      return t;
  }
}

/**
 * Evaluates a single scalar tween matching `NovelCommandUtility::MoveValueUpdate`.
 * Note: In Unity's Novel engine:
 *  - `*TARGET` / `SET` treat `paramValue` as an absolute destination: `start + (paramValue - start) * ease(t)`
 *  - Non-`TARGET` (`LINEAR`, `EASEIN`, `EASEOUT`, `ADD`) treat `paramValue` as a delta offset: `start + paramValue * ease(t)`
 */
export function evalPosMoveScalar(
  moveType: PosMoveType,
  startValue: number,
  paramValue: number,
  elapsed: number,
  duration: number
): { value: number; done: boolean } {
  if (moveType === 'NONE') {
    return { value: startValue, done: true };
  }
  if (moveType === 'SET' || (duration <= 0 && !isRelativePosMove(moveType))) {
    return { value: paramValue, done: true };
  }
  if (moveType === 'ADD' || (duration <= 0 && isRelativePosMove(moveType))) {
    return { value: startValue + paramValue, done: true };
  }
  const progress = clamp01(elapsed / duration);
  const f = easeFactor(moveType, progress);
  const endValue = isRelativePosMove(moveType) ? startValue + paramValue : paramValue;
  return {
    value: startValue + (endValue - startValue) * f,
    done: elapsed >= duration,
  };
}

/**
 * 2D Quadratic Bézier curve (`NovelDotObjectComponentBase::CalRoute` & `NovelStillComponent::CalRoute`)
 */
export function calArcRoute2D(
  start: [number, number],
  end: [number, number],
  mid: [number, number] | null,
  progress: number
): [number, number] {
  const t = clamp01(progress);
  if (!mid) {
    return [start[0] + (end[0] - start[0]) * t, start[1] + (end[1] - start[1]) * t];
  }
  const omt = 1 - t;
  return [
    omt * omt * start[0] + 2 * omt * t * mid[0] + t * t * end[0],
    omt * omt * start[1] + 2 * omt * t * mid[1] + t * t * end[1],
  ];
}

/**
 * 3D ArcMove (`XY`, `YZ`, or `ZX` Bézier plane + linear 3rd axis)
 */
export function calArcRoute3D(
  start: [number, number, number],
  end: [number, number, number],
  arcType: DotArcMoveType,
  mid1: number,
  mid2: number,
  progress: number
): [number, number, number] {
  const t = clamp01(progress);
  if (arcType === 'YZ') {
    const [y, z] = calArcRoute2D([start[1], start[2]], [end[1], end[2]], [mid1, mid2], t);
    return [start[0] + (end[0] - start[0]) * t, y, z];
  }
  if (arcType === 'ZX') {
    const [z, x] = calArcRoute2D([start[2], start[0]], [end[2], end[0]], [mid1, mid2], t);
    return [x, start[1] + (end[1] - start[1]) * t, z];
  }
  // Default 'XY'
  const [x, y] = calArcRoute2D([start[0], start[1]], [end[0], end[1]], [mid1, mid2], t);
  return [x, y, start[2] + (end[2] - start[2]) * t];
}

/**
 * Computes projectile initial velocity & gravity for `NovelDotPrefabComponent::MoveThrow`
 * and evaluates position & tangent Z-angle at elapsed time `t`.
 */
export function computeMoveThrowTrajectory(
  start: [number, number, number],
  end: [number, number, number],
  launchDir: [number, number, number],
  duration: number,
  facingLeft = false
): {
  initialVelocity: [number, number, number];
  gravity: [number, number, number];
} {
  const T = Math.max(0.016, duration);
  let dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const dz = end[2] - start[2];
  if (facingLeft) dx = -dx;

  let lx = facingLeft ? -launchDir[0] : launchDir[0];
  const ly = launchDir[1];
  const lz = launchDir[2];

  const horizDist = Math.hypot(dx, dz);
  const launchHoriz = Math.hypot(lx, lz);

  let vx = dx / T;
  let vz = dz / T;
  let vy: number;
  if (horizDist > 1e-4 && launchHoriz > 1e-4) {
    const slope = ly / launchHoriz;
    vy = (horizDist / T) * slope;
  } else {
    vy = ly !== 0 ? ly : dy / T + 4.9 * T;
  }
  if (facingLeft) {
    vx = -vx;
    lx = -lx;
  }
  // end.y = start.y + vy * T + 0.5 * gy * T^2  =>  gy = 2 * (dy - vy * T) / T^2
  const gy = (2 * (dy - vy * T)) / (T * T);
  return {
    initialVelocity: [vx, vy, vz],
    gravity: [0, gy, 0],
  };
}

export function evalMoveThrowAtTime(
  start: [number, number, number],
  initialVelocity: [number, number, number],
  gravity: [number, number, number],
  t: number,
  isLookAt: boolean,
  baseRotDeg: [number, number, number],
  facingLeft = false
): { position: [number, number, number]; eulerDeg: [number, number, number] } {
  const pos: [number, number, number] = [
    start[0] + initialVelocity[0] * t + 0.5 * gravity[0] * t * t,
    start[1] + initialVelocity[1] * t + 0.5 * gravity[1] * t * t,
    start[2] + initialVelocity[2] * t + 0.5 * gravity[2] * t * t,
  ];
  if (!isLookAt) {
    return { position: pos, eulerDeg: [...baseRotDeg] };
  }
  let vx = initialVelocity[0] + gravity[0] * t;
  const vy = initialVelocity[1] + gravity[1] * t;
  if (facingLeft) vx = -vx;
  let angleDeg = Math.atan2(vy, vx) * (180 / Math.PI);
  if (facingLeft) angleDeg += 180;
  return {
    position: pos,
    eulerDeg: [baseRotDeg[0], baseRotDeg[1], baseRotDeg[2] + angleDeg],
  };
}
