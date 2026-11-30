import { CALIBRATION_STATUS_NAMES, LIVE_CALIBRATION_UNION_TAG } from "./constants";

export interface SegmentData {
  bytes: Uint8Array;
  offset: number;
  lengthWords: number;
}

export interface CalibrationMessage {
  logMonoTime: bigint;
  status: number;
  statusName: string;
  calPerc: number;
  validBlocks: number;
  rpyCalib: number[];
  rpyCalibSpread: number[];
  wideFromDeviceEuler: number[];
  height: number[];
}

export type DeviceType = "unknown" | "neo" | "chffrAndroid" | "chffrIos" | "tici" | "pc" | "tizi" | "mici";

interface StructRef {
  segment: SegmentData;
  dataOffset: number;
  pointerOffset: number;
  dataWords: number;
  pointerCount: number;
}

interface ListRef {
  segment: SegmentData;
  offset: number;
  elementSize: number;
  elementCount: number;
}

const WORD_SIZE = 8;
const EVENT_UNION_TAG_BYTE_OFFSET = 8;
const EVENT_POINTER_FIELD_0 = 0;
const INIT_DATA_UNION_TAG = 0;
const DEVICE_STATE_UNION_TAG = 5;
const INIT_DATA_DEVICE_TYPE_BYTE_OFFSET = 0;
// InitData.params @17 has 14 preceding pointer fields in the wire layout.
const INIT_DATA_PARAMS_POINTER = 14;
const DEVICE_STATE_DEVICE_TYPE_BYTE_OFFSET = 82;
const LIVE_CALIBRATION_STATUS_BYTE_OFFSET = 2;
const LIVE_CALIBRATION_CAL_PERC_BYTE_OFFSET = 1;
const LIVE_CALIBRATION_VALID_BLOCKS_BYTE_OFFSET = 8;

const LIVE_CALIBRATION_POINTER_FIELDS = {
  rpyCalib: 4,
  rpyCalibSpread: 5,
  wideFromDeviceEuler: 6,
  height: 7,
} as const;

const DEVICE_TYPES: Record<number, DeviceType> = {
  0: "unknown",
  1: "neo",
  2: "chffrAndroid",
  3: "chffrIos",
  4: "tici",
  5: "pc",
  6: "tizi",
  7: "mici",
};

export function* readMessages(bytes: Uint8Array): Generator<SegmentData[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cursor = 0;

  while (cursor < bytes.byteLength) {
    if (cursor + 4 > bytes.byteLength) return;
    const segmentCount = view.getUint32(cursor, true) + 1;
    cursor += 4;

    const segmentSizes: number[] = [];
    for (let i = 0; i < segmentCount; i += 1) {
      if (cursor + 4 > bytes.byteLength) return;
      segmentSizes.push(view.getUint32(cursor, true));
      cursor += 4;
    }

    if (segmentCount % 2 === 0) {
      cursor += 4;
    }

    const segments: SegmentData[] = [];
    for (const lengthWords of segmentSizes) {
      const byteLength = lengthWords * WORD_SIZE;
      if (cursor + byteLength > bytes.byteLength) return;
      segments.push({ bytes, offset: cursor, lengthWords });
      cursor += byteLength;
    }

    yield segments;
  }
}

export function findFirstCalibrationMessage(
  bytes: Uint8Array,
  predicate: (message: CalibrationMessage) => boolean = (message) => message.status === 1 && message.rpyCalib.length === 3,
): CalibrationMessage | null {
  return findCalibrationMessages(bytes, predicate)[0] ?? null;
}

export function findCalibrationMessages(
  bytes: Uint8Array,
  predicate: (message: CalibrationMessage) => boolean = (message) => message.status === 1 && message.rpyCalib.length === 3,
): CalibrationMessage[] {
  const messages: CalibrationMessage[] = [];
  for (const segments of readMessages(bytes)) {
    const msg = readLiveCalibrationMessage(segments);
    if (msg && predicate(msg)) {
      messages.push(msg);
    }
  }
  return messages;
}

export function findDeviceType(bytes: Uint8Array): DeviceType | null {
  for (const segments of readMessages(bytes)) {
    const deviceType = readDeviceTypeMessage(segments);
    if (deviceType && deviceType !== "unknown") return deviceType;
  }
  return null;
}

export function readRouteStartCameraOffset(bytes: Uint8Array): number | null {
  const segments = readMessages(bytes).next().value;
  if (!segments?.length) return null;
  const root = readStructPointer(segments, 0, segments[0].offset);
  if (!root || root.dataWords < 2 || root.pointerCount === 0 ||
      getUint16(root, EVENT_UNION_TAG_BYTE_OFFSET) !== INIT_DATA_UNION_TAG) return null;
  const initData = readStructPointer(segments, root.segmentIndex, pointerFieldOffset(root, EVENT_POINTER_FIELD_0));
  if (!initData || initData.pointerCount <= INIT_DATA_PARAMS_POINTER) return null;
  const params = readStructPointer(segments, initData.segmentIndex, pointerFieldOffset(initData, INIT_DATA_PARAMS_POINTER));
  if (!params || params.pointerCount === 0) return null;

  const entries = readListPointer(segments, params.segmentIndex, pointerFieldOffset(params, 0));
  if (!entries || entries.elementSize !== 7 ||
      !containsBytes(entries.segment, entries.offset, (entries.elementCount + 1) * WORD_SIZE)) return null;
  const tag = readUint64(entries.segment.bytes, entries.offset);
  const entryCount = Number((tag >> 2n) & 0x3fffffffn);
  const dataWords = Number((tag >> 32n) & 0xffffn);
  const pointerCount = Number(tag >> 48n);
  const entryWords = dataWords + pointerCount;
  if ((tag & 3n) !== 0n || pointerCount < 2 || entryCount * entryWords > entries.elementCount) return null;

  for (let index = 0; index < entryCount; index += 1) {
    const keyPointer = entries.offset + (1 + index * entryWords + dataWords) * WORD_SIZE;
    const key = readByteList(segments, entries.segmentIndex, keyPointer, 13);
    if (key !== "CameraOffset\0") continue;

    const value = readByteList(segments, entries.segmentIndex, keyPointer + WORD_SIZE, 64)?.trim();
    if (!value || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return null;
    const offset = Number(value);
    return Number.isFinite(offset) ? offset : null;
  }
  return null;
}

function readByteList(segments: SegmentData[], segmentIndex: number, pointerOffset: number, maxBytes: number): string | null {
  const list = readListPointer(segments, segmentIndex, pointerOffset);
  if (!list || list.elementSize !== 2 || list.elementCount > maxBytes ||
      !containsBytes(list.segment, list.offset, list.elementCount)) return null;
  return String.fromCharCode(...list.segment.bytes.subarray(list.offset, list.offset + list.elementCount));
}

export function readLiveCalibrationMessage(segments: SegmentData[]): CalibrationMessage | null {
  if (segments.length === 0) return null;
  const root = readStructPointer(segments, 0, segments[0].offset);
  if (!root) return null;

  const unionTag = getUint16(root, EVENT_UNION_TAG_BYTE_OFFSET);
  if (unionTag !== LIVE_CALIBRATION_UNION_TAG) return null;

  const liveCalibration = readStructPointer(segments, root.segmentIndex, pointerFieldOffset(root, EVENT_POINTER_FIELD_0));
  if (!liveCalibration) return null;

  const status = getUint16(liveCalibration, LIVE_CALIBRATION_STATUS_BYTE_OFFSET);
  return {
    logMonoTime: getBigUint64(root, 0),
    status,
    statusName: CALIBRATION_STATUS_NAMES[status] ?? `unknown (${status})`,
    calPerc: getInt8(liveCalibration, LIVE_CALIBRATION_CAL_PERC_BYTE_OFFSET),
    validBlocks: getInt32(liveCalibration, LIVE_CALIBRATION_VALID_BLOCKS_BYTE_OFFSET),
    rpyCalib: readFloat32List(segments, liveCalibration, LIVE_CALIBRATION_POINTER_FIELDS.rpyCalib),
    rpyCalibSpread: readFloat32List(segments, liveCalibration, LIVE_CALIBRATION_POINTER_FIELDS.rpyCalibSpread),
    wideFromDeviceEuler: readFloat32List(segments, liveCalibration, LIVE_CALIBRATION_POINTER_FIELDS.wideFromDeviceEuler),
    height: readFloat32List(segments, liveCalibration, LIVE_CALIBRATION_POINTER_FIELDS.height),
  };
}

function readDeviceTypeMessage(segments: SegmentData[]): DeviceType | null {
  if (segments.length === 0) return null;
  const root = readStructPointer(segments, 0, segments[0].offset);
  if (!root) return null;

  const unionTag = getUint16(root, EVENT_UNION_TAG_BYTE_OFFSET);
  if (unionTag !== INIT_DATA_UNION_TAG && unionTag !== DEVICE_STATE_UNION_TAG) return null;

  const eventPayload = readStructPointer(segments, root.segmentIndex, pointerFieldOffset(root, EVENT_POINTER_FIELD_0));
  if (!eventPayload) return null;

  const rawDeviceType =
    unionTag === INIT_DATA_UNION_TAG
      ? getUint16(eventPayload, INIT_DATA_DEVICE_TYPE_BYTE_OFFSET)
      : getUint16(eventPayload, DEVICE_STATE_DEVICE_TYPE_BYTE_OFFSET);
  return DEVICE_TYPES[rawDeviceType] ?? "unknown";
}

function pointerFieldOffset(ref: StructRef & { segmentIndex: number }, pointerIndex: number): number {
  return ref.pointerOffset + pointerIndex * WORD_SIZE;
}

function readStructPointer(
  segments: SegmentData[],
  segmentIndex: number,
  pointerOffset: number,
): (StructRef & { segmentIndex: number }) | null {
  const pointer = resolvePointer(segments, segmentIndex, pointerOffset);
  if (!pointer || (pointer.raw & 3n) !== 0n) return null;
  const { raw, segment, offset: dataOffset } = pointer;

  const dataWords = Number((raw >> 32n) & 0xffffn);
  const pointerCount = Number((raw >> 48n) & 0xffffn);
  if (!containsBytes(segment, dataOffset, (dataWords + pointerCount) * WORD_SIZE)) return null;
  const pointerSectionOffset = dataOffset + dataWords * WORD_SIZE;

  return {
    segment,
    segmentIndex: pointer.segmentIndex,
    dataOffset,
    pointerOffset: pointerSectionOffset,
    dataWords,
    pointerCount,
  };
}

function readFloat32List(segments: SegmentData[], ref: StructRef & { segmentIndex: number }, pointerIndex: number): number[] {
  if (pointerIndex >= ref.pointerCount) return [];
  const list = readListPointer(segments, ref.segmentIndex, pointerFieldOffset(ref, pointerIndex));
  if (!list) return [];
  if (list.elementSize !== 4) {
    throw new Error(`Expected Float32 list, got Cap'n Proto element size ${list.elementSize}.`);
  }
  if (!containsBytes(list.segment, list.offset, list.elementCount * 4)) {
    throw new Error("Float32 list exceeds its Cap'n Proto segment.");
  }

  const view = new DataView(list.segment.bytes.buffer, list.segment.bytes.byteOffset, list.segment.bytes.byteLength);
  const values: number[] = [];
  for (let i = 0; i < list.elementCount; i += 1) {
    values.push(view.getFloat32(list.offset + i * 4, true));
  }
  return values;
}

function readListPointer(segments: SegmentData[], segmentIndex: number, pointerOffset: number): (ListRef & { segmentIndex: number }) | null {
  const pointer = resolvePointer(segments, segmentIndex, pointerOffset);
  if (!pointer || (pointer.raw & 3n) !== 1n) return null;
  const { raw } = pointer;
  return {
    segment: pointer.segment,
    segmentIndex: pointer.segmentIndex,
    offset: pointer.offset,
    elementSize: Number((raw >> 32n) & 7n),
    elementCount: Number(raw >> 35n),
  };
}

function resolvePointer(segments: SegmentData[], segmentIndex: number, pointerOffset: number) {
  let segment = segments[segmentIndex];
  if (!segment || !containsBytes(segment, pointerOffset, WORD_SIZE)) return null;
  let raw = readUint64(segment.bytes, pointerOffset);
  if ((raw & 3n) === 2n) {
    const doubleFar = (raw & 4n) !== 0n;
    segmentIndex = Number(raw >> 32n);
    segment = segments[segmentIndex];
    if (!segment) return null;
    pointerOffset = farPointerOffset(segment, raw);
    if (!containsBytes(segment, pointerOffset, doubleFar ? 2 * WORD_SIZE : WORD_SIZE)) return null;
    raw = readUint64(segment.bytes, pointerOffset);
    if (doubleFar) {
      if ((raw & 7n) !== 2n) return null;
      const tag = readUint64(segment.bytes, pointerOffset + WORD_SIZE);
      segmentIndex = Number(raw >> 32n);
      segment = segments[segmentIndex];
      if (!segment) return null;
      return { raw: tag, segment, segmentIndex, offset: farPointerOffset(segment, raw) };
    }
  }
  if (raw === 0n) return null;
  const offsetWords = signed30(Number((raw >> 2n) & 0x3fffffffn));
  return { raw, segment, segmentIndex, offset: pointerOffset + WORD_SIZE + offsetWords * WORD_SIZE };
}

function farPointerOffset(segment: SegmentData, raw: bigint): number {
  return segment.offset + Number((raw >> 3n) & 0x1fffffffn) * WORD_SIZE;
}

function containsBytes(segment: SegmentData, offset: number, length: number): boolean {
  return offset >= segment.offset && offset + length <= segment.offset + segment.lengthWords * WORD_SIZE;
}

function readUint64(bytes: Uint8Array, byteOffset: number): bigint {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getBigUint64(byteOffset, true);
}

function getBigUint64(ref: StructRef, relativeOffset: number): bigint {
  const view = new DataView(ref.segment.bytes.buffer, ref.segment.bytes.byteOffset, ref.segment.bytes.byteLength);
  return view.getBigUint64(ref.dataOffset + relativeOffset, true);
}

function getUint16(ref: StructRef, relativeOffset: number): number {
  const view = new DataView(ref.segment.bytes.buffer, ref.segment.bytes.byteOffset, ref.segment.bytes.byteLength);
  return view.getUint16(ref.dataOffset + relativeOffset, true);
}

function getInt32(ref: StructRef, relativeOffset: number): number {
  const view = new DataView(ref.segment.bytes.buffer, ref.segment.bytes.byteOffset, ref.segment.bytes.byteLength);
  return view.getInt32(ref.dataOffset + relativeOffset, true);
}

function getInt8(ref: StructRef, relativeOffset: number): number {
  const view = new DataView(ref.segment.bytes.buffer, ref.segment.bytes.byteOffset, ref.segment.bytes.byteLength);
  return view.getInt8(ref.dataOffset + relativeOffset);
}

function signed30(value: number): number {
  return value & 0x20000000 ? value - 0x40000000 : value;
}
