import { crc32, deflateSync } from 'node:zlib';

export function png(alternate = false) {
  const chunk = (tag,data) => {
    const name = Buffer.from(tag);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(Buffer.concat([name,data])));
    return Buffer.concat([header,name,data,checksum]);
  };
  const dimensions = Buffer.alloc(13);
  dimensions.writeUInt32BE(480);
  dimensions.writeUInt32BE(320,4);
  dimensions[8] = 8;
  dimensions[9] = 2;
  const stride = 1441;
  const pixels = Buffer.alloc(stride * 320);
  for (let y=0; y<320; y++) {
    for (let x=0; x<480; x++) {
      const rectangle = x>120 && x<360 && y>80 && y<240;
      pixels.set(rectangle ? (alternate ? [231,113,44] : [40,208,57]) : [93,35,149],y*stride + 1 + 3*x);
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',dimensions),
    chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
}

export function zip(entries) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const [path,value] of entries) {
    const name = Buffer.from(path);
    const data = Buffer.from(value);
    const hash = crc32(data);
    const record = Buffer.alloc(30);
    record.writeUInt32LE(0x04034b50);
    record.writeUInt16LE(20,4);
    record.writeUInt16LE(0x800,6);
    record.writeUInt16LE(33,12);
    record.writeUInt32LE(hash,14);
    record.writeUInt32LE(data.length,18);
    record.writeUInt32LE(data.length,22);
    record.writeUInt16LE(name.length,26);
    parts.push(record,name,data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20,4);
    central.writeUInt16LE(20,6);
    central.writeUInt16LE(0x800,8);
    central.writeUInt16LE(33,14);
    central.writeUInt32LE(hash,16);
    central.writeUInt32LE(data.length,20);
    central.writeUInt32LE(data.length,24);
    central.writeUInt16LE(name.length,28);
    central.writeUInt32LE(offset,42);
    directory.push(central,name);
    offset += record.length+name.length+data.length;
  }
  const tail = Buffer.alloc(22);
  tail.writeUInt32LE(0x06054b50);
  tail.writeUInt16LE(entries.length,8);
  tail.writeUInt16LE(entries.length,10);
  tail.writeUInt32LE(directory.reduce((sum,part) => sum+part.length,0),12);
  tail.writeUInt32LE(offset,16);
  return Buffer.concat([...parts,...directory,tail]);
}
