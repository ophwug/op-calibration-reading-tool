import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CalibrationMessage } from "./capnp";
import { findCalibrationMessages, findDeviceType, readRouteStartCameraOffset } from "./capnp";
import { decompressLog } from "./decompress";
import { scanRouteForFirstValidCalibration, scanRouteForInvalidCalibration } from "./scan";

vi.mock("./decompress", () => ({
  decompressLog: vi.fn((bytes: Uint8Array, url: string) => {
    if (url.includes("/1/qlog.zst")) throw new Error("unexpected EOF");
    return bytes;
  }),
}));

vi.mock("./capnp", () => ({
  findDeviceType: vi.fn(() => "mici"),
  readRouteStartCameraOffset: vi.fn(() => 4),
  findCalibrationMessages: vi.fn(() => [
    {
      logMonoTime: 1n,
      status: 1,
      statusName: "calibrated",
      calPerc: 100,
      validBlocks: 20,
      rpyCalib: [0, 0, 0],
      rpyCalibSpread: [],
      wideFromDeviceEuler: [],
      height: [],
    } satisfies CalibrationMessage,
  ]),
}));

describe("full route scan", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readRouteStartCameraOffset).mockReturnValue(4);
    vi.mocked(findCalibrationMessages).mockReturnValue([
      {
        logMonoTime: 1n,
        status: 1,
        statusName: "calibrated",
        calPerc: 100,
        validBlocks: 20,
        rpyCalib: [0, 0, 0],
        rpyCalibSpread: [],
        wideFromDeviceEuler: [],
        height: [],
      },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/files")) {
          return Response.json({
            qlogs: ["https://example.test/route/0/qlog.zst", "https://example.test/route/1/qlog.zst"],
            qcameras: ["https://example.test/route/0/qcamera.ts", "https://example.test/route/1/qcamera.ts"],
          });
        }
        if (url.endsWith("/v1/route/test%7Croute/")) {
          return Response.json({ fullname: "test|route" });
        }
        return new Response(new Uint8Array([1]));
      }),
    );
  });

  it("reports unreadable segments as an incomplete scan instead of throwing", async () => {
    const result = await scanRouteForInvalidCalibration("test|route", () => {});

    expect(result.resultType).toBe("incomplete");
    expect(result.reason).toBe("scan-incomplete");
    expect(result.scannedSegments).toBe(1);
    expect(result.totalSegments).toBe(2);
    expect(result.readFailures).toMatchObject([
      {
        segment: 1,
        message: "unexpected EOF while decompressing; this log segment looks truncated",
      },
    ]);
    expect(result.routeInfo?.deviceType).toBe("mici");
    expect(result.routeStartCameraOffset).toBe(4);
    expect(result.qcameraPreview).toMatchObject({
      logUrl: "https://example.test/route/1/qcamera.ts",
      reason: "unreadable-segment",
      segment: 1,
    });
    expect(findDeviceType).toHaveBeenCalledTimes(1);
    expect(decompressLog).toHaveBeenCalledTimes(2);
  });
});

describe("quick route scan", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readRouteStartCameraOffset).mockReturnValue(null);
    vi.mocked(findCalibrationMessages).mockReturnValue([]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/files")) {
          return Response.json({
            qlogs: ["https://example.test/route/0/qlog.zst", "https://example.test/route/1/qlog.zst"],
            qcameras: [],
          });
        }
        if (url.endsWith("/v1/route/test%7Croute/")) {
          return Response.json({ fullname: "test|route" });
        }
        return new Response(new Uint8Array([1]));
      }),
    );
  });

  it("reports unreadable segments clearly when no valid calibration is found", async () => {
    await expect(scanRouteForFirstValidCalibration("test|route", () => {})).rejects.toThrow(
      "Decoded 1 uploaded qlog segment(s) and skipped 1 unreadable segment(s), but found no valid liveCalibration messages. This usually means calibrationd did not publish on this drive.",
    );

    expect(decompressLog).toHaveBeenCalledTimes(2);
  });

  it("reports an out-of-range camera offset even without a valid calibration", async () => {
    vi.mocked(readRouteStartCameraOffset).mockReturnValue(4);
    await expect(scanRouteForFirstValidCalibration("test|route", () => {})).rejects.toThrow(
      "Decoded 1 uploaded qlog segment(s) and skipped 1 unreadable segment(s), but found no valid liveCalibration messages. CameraOffset was 4 m at route start",
    );
  });

  it("scans only an explicitly selected segment", async () => {
    vi.mocked(decompressLog).mockImplementation((bytes) => bytes);
    vi.mocked(readRouteStartCameraOffset).mockReturnValue(0);
    vi.mocked(findCalibrationMessages).mockReturnValue([
      {
        logMonoTime: 1n,
        status: 1,
        statusName: "calibrated",
        calPerc: 100,
        validBlocks: 20,
        rpyCalib: [0, 0, 0],
        rpyCalibSpread: [],
        wideFromDeviceEuler: [],
        height: [],
      },
    ]);

    const result = await scanRouteForFirstValidCalibration("test|route/1", () => {});

    expect(result.segment).toBe(1);
    expect(result.routeStartCameraOffset).toBe(0);
    expect(result.resultType).toBe("valid");
    expect(result.reason).toBe("no-invalid-found");
    expect(result.scannedSegments).toBe(1);
    expect(result.totalSegments).toBe(1);
    expect(decompressLog).toHaveBeenCalledTimes(1);
    expect(decompressLog).toHaveBeenCalledWith(expect.any(Uint8Array), "https://example.test/route/1/qlog.zst");
  });

  it("checks the entire selected segment for invalid calibration", async () => {
    vi.mocked(decompressLog).mockImplementation((bytes) => bytes);
    const validMessage = {
      logMonoTime: 1n,
      status: 1,
      statusName: "calibrated",
      calPerc: 100,
      validBlocks: 20,
      rpyCalib: [0, 0, 0],
      rpyCalibSpread: [],
      wideFromDeviceEuler: [],
      height: [],
    } satisfies CalibrationMessage;
    const invalidMessage = {
      ...validMessage,
      logMonoTime: 2n,
      status: 2,
      statusName: "invalid",
    } satisfies CalibrationMessage;
    vi.mocked(findCalibrationMessages).mockReturnValue([validMessage, invalidMessage]);

    const result = await scanRouteForFirstValidCalibration("test|route/1", () => {});

    expect(result.resultType).toBe("invalid");
    expect(result.reason).toBe("status-invalid");
    expect(result.message).toBe(invalidMessage);
    expect(result.previousValid?.message).toBe(validMessage);
    expect(result.scannedSegments).toBe(1);
    expect(result.totalSegments).toBe(1);
    expect(decompressLog).toHaveBeenCalledTimes(1);
  });
});
