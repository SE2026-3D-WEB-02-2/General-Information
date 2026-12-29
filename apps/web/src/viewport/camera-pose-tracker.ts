import { type Camera, Quaternion, Vector3 } from 'three';

/**
 * Tells whether the camera moved or turned since the last frame. The browser and R3F send no pointer
 * event when the scene moves under a still pointer (wheel zoom, orbit, flight), so the hover has to be
 * dropped from the frame loop. Compared exactly: camera-controls gives the same pose in every frame at rest.
 */
export class CameraPoseTracker {
  private readonly position = new Vector3();
  private readonly quaternion = new Quaternion();
  private known = false;

  /** Call once per frame. The first call only records the pose. */
  public update(camera: Camera): boolean {
    const moved = this.known && !(this.position.equals(camera.position) && this.quaternion.equals(camera.quaternion));
    this.known = true;
    this.position.copy(camera.position);
    this.quaternion.copy(camera.quaternion);
    return moved;
  }
}
