import { distanceMeters } from '../demo/guidedTour/distance';

export type MapOrientation = 'north-up' | 'course-up';
export type CameraMotion = { heading: number | null; speedKmh: number | null; timestampMs: number; accuracyMeters?: number };
export const cameraReliability = { maxCourseAgeMs: 20_000, minCourseSpeedKmh: 5, maxCourseAccuracyMeters: 100 } as const;

export function nearestHeading(previous: number, next: number): number {
  return previous + ((next - previous + 540) % 360 + 360) % 360 - 180;
}

export function hasReliableMovementCourse(motion: CameraMotion | null | undefined, now: number): motion is CameraMotion & { heading: number } {
  return !!motion && now >= motion.timestampMs && now - motion.timestampMs <= cameraReliability.maxCourseAgeMs &&
    (motion.accuracyMeters === undefined || (motion.accuracyMeters >= 0 && motion.accuracyMeters <= cameraReliability.maxCourseAccuracyMeters)) &&
    motion.speedKmh !== null && Number.isFinite(motion.speedKmh) && motion.speedKmh >= cameraReliability.minCourseSpeedKmh &&
    motion.heading !== null && motion.heading >= 0 && motion.heading < 360;
}

type Coordinate = { latitude: number; longitude: number };
export function relativePoiDirection(origin: Coordinate | undefined, target: Coordinate | undefined, motion: CameraMotion | null, now: number) {
  if (!origin || !target || !hasReliableMovementCourse(motion, now)) return undefined;
  if (distanceMeters(origin, target) <= Math.max(25, motion.accuracyMeters ?? 0)) return undefined;
  const radians = Math.PI / 180;
  const latitude = origin.latitude * radians;
  const targetLatitude = target.latitude * radians;
  const deltaLongitude = (target.longitude - origin.longitude) * radians;
  const bearing = Math.atan2(Math.sin(deltaLongitude) * Math.cos(targetLatitude),
    Math.cos(latitude) * Math.sin(targetLatitude) - Math.sin(latitude) * Math.cos(targetLatitude) * Math.cos(deltaLongitude)) / radians;
  const delta = nearestHeading(motion.heading, bearing) - motion.heading;
  if (Math.abs(delta) <= 45) return 'ahead';
  if (Math.abs(delta) >= 135) return 'behind';
  return delta > 0 ? 'right' : 'left';
}

type VehicleFrame = { width: number; height: number; top: number; bottom: number; subject?: Coordinate; nearby?: Coordinate };
export type VehicleCameraFix = CameraMotion & Coordinate;
const vehicleCamera = {
  minSpan: 620, maxSpan: 5200, minSpeed: 15, maxSpeed: 110, spanPerKmh: 15,
  spanTolerance: 0.09, maxSpanGrowth: 1.22, minSpanRatio: 0.82,
  tickMs: 500, maxFixAgeMs: 6000, maxFixAccuracyMeters: 50, maxBlendMs: 1800, turnDegreesPerTick: 24 } as const;
export const vehicleCameraTickMs = vehicleCamera.tickMs;

export function markersInViewport<T extends { coordinate: Coordinate }>(markers: T[], region: Coordinate & {
  latitudeDelta: number; longitudeDelta: number;
}): T[] {
  return markers.filter(({ coordinate }) =>
    Math.abs(coordinate.latitude - region.latitude) <= region.latitudeDelta * 0.6 &&
    Math.abs(nearestHeading(region.longitude, coordinate.longitude) - region.longitude) <= region.longitudeDelta * 0.6,
  ).slice(0, 8);
}

function isPlausibleVehicleFix(fix: VehicleCameraFix, previous: VehicleCameraFix | undefined): boolean {
  if (!previous) return true;
  const elapsedSeconds = (fix.timestampMs - previous.timestampMs) / 1000;
  if (elapsedSeconds <= 0) return false;
  if (elapsedSeconds > vehicleCamera.maxFixAgeMs / 1000) return true; // Re-anchor once after a genuine GPS gap.
  const speedMps = Math.min(60, Math.max(fix.speedKmh ?? 0, previous.speedKmh ?? 0) / 3.6);
  const errorAllowance = (fix.accuracyMeters ?? 0) + (previous.accuracyMeters ?? 0) + 15;
  return distanceMeters(previous, fix) <= errorAllowance + 2 * speedMps * elapsedSeconds;
}

/** Camera state only. Speed gating is course reliability, never a movement classifier. */
export class MapCameraController {
  orientation: MapOrientation = 'course-up';
  following = true;
  heading = 0;
  reliableCourse = false;
  private validCourse?: { heading: number; timestampMs: number; accuracyMeters?: number };
  private last?: { latitude?: number; longitude?: number; heading: number };

  private vehicleFix?: VehicleCameraFix;
  private blendFrom?: Coordinate;
  private blendMs = 0;
  private lastVehicleTick?: number;
  private lastVehicleCenter?: Coordinate;
  private lastVehicleHeading?: number;
  private orientationChanged = false;

  private spanMeters?: number;
  private frameOffset?: number;
  private frameSubject?: Coordinate;

  // Fit the two endpoints in screen space. Only incidental features are bounded by the normal road scale.
  private frameVehicle(center: Coordinate, speed: number | null, frame: VehicleFrame) {
    const {height, width, top, bottom} = frame;
    const subject = frame.subject ?? frame.nearby;
    const usable = Math.max(height * 0.28, height - top - bottom);
    const policy = vehicleCamera;
    const base = policy.minSpan + Math.max(0, Math.min(policy.maxSpeed, speed ?? 0) - policy.minSpeed) * policy.spanPerKmh;
    const radians = this.heading * Math.PI / 180;
    const cosLat = Math.max(0.1, Math.cos(center.latitude * Math.PI / 180));
    const east = subject ? (nearestHeading(center.longitude, subject.longitude) - center.longitude) * 111320 * cosLat : 0;
    const north = subject ? (subject.latitude - center.latitude) * 111320 : 0;
    const x = east * Math.cos(radians) - north * Math.sin(radians);
    const y = east * Math.sin(radians) + north * Math.cos(radians);
    const fit = height * Math.max(Math.abs(x) / Math.max(100, width - 210), Math.abs(y) / Math.max(100, usable - 150));
    const canFit = !!subject && (!!frame.subject || fit <= policy.maxSpan);
    const wanted = Math.max(base, canFit ? fit : 0);
    const old = this.spanMeters ?? wanted;
    const span = Math.abs(wanted - old) < old * policy.spanTolerance && (!canFit || old >= fit) ? old :
      Math.max(frame.subject ? fit : 0, old * policy.minSpanRatio, Math.min(old * policy.maxSpanGrowth, wanted));
    // During a zoom transition, keep the vehicle inside the usable rectangle.
    const fraction = canFit ? 0.5 * Math.min(1, span / Math.max(1, fit)) : 0;
    const offset = (top - bottom) / 2 + (canFit ? 0 : usable * 0.12);
    const changed = span !== this.spanMeters || offset !== this.frameOffset ||
      subject?.latitude !== this.frameSubject?.latitude || subject?.longitude !== this.frameSubject?.longitude;
    this.spanMeters = span;
    this.frameOffset = offset;
    this.frameSubject = subject;
    const meters = offset * span / height;
    return {
      changed,
      center: {
        latitude: Math.max(-90, Math.min(90, center.latitude + (north * fraction + meters * Math.cos(radians)) / 111320)),
        longitude: (center.longitude + (east * fraction + meters * Math.sin(radians)) / (111320 * cosLat) + 540) % 360 - 180,
      },
      altitude: span * 1.85,
      zoom: Math.log2(156543.03 * cosLat * height / span),
    };
  }

  updateVehicle(fix: VehicleCameraFix | undefined, now: number, frame?: VehicleFrame) {
    const previous = this.vehicleFix;
    if (fix && now >= fix.timestampMs &&
        now - fix.timestampMs <= vehicleCamera.maxFixAgeMs && Math.abs(fix.latitude) <= 90 && Math.abs(fix.longitude) <= 180 &&
        fix.accuracyMeters !== undefined && fix.accuracyMeters >= 0 && fix.accuracyMeters <= vehicleCamera.maxFixAccuracyMeters &&
        isPlausibleVehicleFix(fix, previous)) {
      this.vehicleFix = fix;
      this.blendFrom = previous && this.lastVehicleCenter && fix.timestampMs - previous.timestampMs <= vehicleCamera.maxFixAgeMs
        ? this.lastVehicleCenter : fix;
      this.blendMs = previous ? Math.min(vehicleCamera.maxBlendMs, fix.timestampMs - previous.timestampMs) : 0;
    }
    const accepted = this.vehicleFix;
    if (!accepted || (!this.following && !this.orientationChanged)) return undefined;
    if (!this.orientationChanged && this.lastVehicleTick !== undefined && now - this.lastVehicleTick < vehicleCamera.tickMs) return undefined;
    if (this.lastVehicleHeading === undefined) this.lastVehicleHeading = this.heading;
    this.lastVehicleTick = now;

    const fresh = now - accepted.timestampMs <= vehicleCamera.maxFixAgeMs;
    const moving = accepted.speedKmh !== null && accepted.speedKmh >= cameraReliability.minCourseSpeedKmh;
    const progress = this.blendMs > 0 ? Math.min(1, (now - accepted.timestampMs) / this.blendMs) : 1;
    const from = this.blendFrom ?? accepted;
    const stationaryJitter = !moving && this.lastVehicleCenter &&
      Math.abs(this.lastVehicleCenter.latitude - accepted.latitude) < 0.000045 &&
      Math.abs(nearestHeading(this.lastVehicleCenter.longitude, accepted.longitude) - this.lastVehicleCenter.longitude) < 0.000045;
    const center = !fresh || stationaryJitter ? this.lastVehicleCenter : {
      latitude: from.latitude + (accepted.latitude - from.latitude) * progress,
      longitude: ((from.longitude + (nearestHeading(from.longitude, accepted.longitude) - from.longitude) * progress + 540) % 360) - 180,
    };
    const wanted = this.update(center ?? accepted, fresh && moving ? accepted : null, now);
    if (!wanted && center === undefined) return undefined;
    const oldHeading = this.lastVehicleHeading;
    const delta = nearestHeading(oldHeading, this.heading) - oldHeading;
    const automaticStep = Math.max(-vehicleCamera.turnDegreesPerTick, Math.min(vehicleCamera.turnDegreesPerTick, delta));
    const nextHeading = oldHeading + (this.orientationChanged ? delta : automaticStep);
    this.heading = nextHeading;
    const centerChanged = this.following && center && (this.lastVehicleCenter?.latitude !== center.latitude || this.lastVehicleCenter?.longitude !== center.longitude);
    const changed = centerChanged || nextHeading !== oldHeading || this.orientationChanged;
    this.orientationChanged = false;
    this.lastVehicleHeading = nextHeading;
    if (centerChanged) this.lastVehicleCenter = center;
    if (center && this.following && fresh && frame && frame.width > 0 && frame.height > 0) {
      const view = this.frameVehicle(center, accepted.speedKmh, frame);
      return changed || view.changed ? { center: view.center, heading: nextHeading, altitude: view.altitude, zoom: view.zoom } : undefined;
    }
    return changed ? { ...(centerChanged ? { center } : {}), heading: nextHeading } : undefined;
  }

  pan(): void { this.following = false; }
  follow(): void { this.following = true; this.last = undefined; this.lastVehicleCenter = undefined; this.orientationChanged = true; }
  toggleOrientation(): void { this.orientationChanged = true; this.orientation = this.orientation === 'north-up' ? 'course-up' : 'north-up'; }

  update(coordinate: { latitude: number; longitude: number }, motion: CameraMotion | null, now: number) {
    if (hasReliableMovementCourse(motion, now) && (!this.validCourse || motion.timestampMs >= this.validCourse.timestampMs)) {
      this.validCourse = { heading: motion.heading, timestampMs: motion.timestampMs };
    }
    this.reliableCourse = Boolean(this.validCourse && now - this.validCourse.timestampMs <= cameraReliability.maxCourseAgeMs);
    if (!this.following && !this.orientationChanged) return undefined;
    const next = this.orientation === 'course-up' && this.reliableCourse ? this.validCourse!.heading : 0;
    this.heading = nearestHeading(this.heading, next);
    const command = { ...(this.following ? coordinate : {}), heading: this.heading };
    if (this.last?.latitude === command.latitude && this.last?.longitude === command.longitude && this.last?.heading === command.heading) return undefined;
    this.last = command;
    if (!this.vehicleFix) this.orientationChanged = false;
    return { ...(this.following ? { center: coordinate } : {}), heading: this.heading };
  }
}

// Reserve label space in priority order without removing tappable pins.
export function mapLabelIds(markers: readonly {id:string; coordinate:Coordinate}[], region: Coordinate & {
  latitudeDelta:number; longitudeDelta:number;
}, width:number, height:number) {
  const labels = new Set<string>();
  const occupied: {x:number;y:number}[] = [];
  for (const {id,coordinate} of markers) {
    const x = (nearestHeading(region.longitude,coordinate.longitude)-region.longitude)*width/region.longitudeDelta;
    const y = (coordinate.latitude-region.latitude)*height/region.latitudeDelta;
    if (occupied.some(p => Math.abs(p.x-x)<198 && Math.abs(p.y-y)<86)) continue;
    labels.add(id);
    occupied.push({x,y});
  }
  return labels;
}
