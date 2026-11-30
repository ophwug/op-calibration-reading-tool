import { describe, expect, it } from "vitest";
import { findDeviceType, readRouteStartCameraOffset } from "./capnp";

describe("Cap'n Proto log parsing", () => {
  it("reads the stable initData deviceType field", () => {
    expect(findDeviceType(minimalInitDataMessage(7))).toBe("mici");
    expect(findDeviceType(minimalInitDataMessage(4))).toBe("tici");
  });

  it.each([
    ["4.0", 4],
    ["0.0", 0],
    ["-.4", -0.4],
    ["4 m", null],
  ])("reads the logged offset %s from a multi-segment initData message", (value, expected) => {
    const bytes = cameraOffsetInitData();
    // The final word contains the three-byte Data value and its padding.
    bytes.set(new TextEncoder().encode(value), bytes.length - 8);
    expect(findDeviceType(bytes)).toBe("tizi");
    expect(readRouteStartCameraOffset(bytes)).toBe(expected);
  });

  it("leaves the offset unknown when initData lacks the parameter map", () => {
    expect(readRouteStartCameraOffset(minimalInitDataMessage(6))).toBeNull();
  });
});

function cameraOffsetInitData(): Uint8Array {
  // Generated with capnp encode --segment-size=2 from the InitData wire layout.
  // A different parameter also contains "CameraOffset" as its value.
  const encoded = [
    "CAAAAAEAAAAEAAAAGAAAAAIAAAAGAAAAAgAAAAMAAAADAAAAAgAAAAIAAAABAAAAAAAAAAIAAQAAAAAAAAAAAAAAAAAAAAAAAgAA",
    "AAIAAAAAAAAAAgAVAAYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAAMAAAAA",
    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAIAAAAEAAAAAQAAACcAAAAIAAAA",
    "AAACAAIAAAAFAAAAAgAAAAYAAAACAAAABwAAAAIAAAAIAAAAAQAAAEIAAABFeGFtcGxlAAEAAABiAAAAQ2FtZXJhT2Zmc2V0AAAA",
    "AAEAAABqAAAAQ2FtZXJhT2Zmc2V0AAAAAAEAAAAaAAAANC4wAAAAAAA=",
  ].join("");
  return Uint8Array.from(atob(encoded), (byte) => byte.charCodeAt(0));
}

function minimalInitDataMessage(deviceType: number): Uint8Array {
  const bytes = new Uint8Array(48);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0, true);
  view.setUint32(4, 5, true);

  const segmentOffset = 8;
  writeStructPointer(view, segmentOffset, 0, 2, 1);
  view.setUint16(segmentOffset + 16, 0, true);

  writeStructPointer(view, segmentOffset + 24, 0, 1, 0);
  view.setUint16(segmentOffset + 32, deviceType, true);
  return bytes;
}

function writeStructPointer(view: DataView, offset: number, offsetWords: number, dataWords: number, pointerCount: number): void {
  const raw = (BigInt(offsetWords) << 2n) | (BigInt(dataWords) << 32n) | (BigInt(pointerCount) << 48n);
  view.setBigUint64(offset, raw, true);
}
