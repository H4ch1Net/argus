// City node card and search text. Pure.

import { osmLink } from '../overpass/parse.js';
import { nodeInfo } from './kinds.js';

const SERVICES = {
  mobile_phone: 'mobile',
  radio: 'radio',
  television: 'TV',
  microwave: 'microwave link',
  radar: 'radar',
  satellite: 'satellite',
  'gsm-r': 'railway (GSM-R)',
  bos: 'emergency services',
  amateur_radio: 'amateur radio',
};

/** The services a mast is mapped as carrying, in words. */
export function servicesOf(tags = {}) {
  return Object.entries(SERVICES)
    .filter(([k]) => tags[`communication:${k}`] && tags[`communication:${k}`] !== 'no')
    .map(([, label]) => label);
}

/** "66000;11000" (volts) -> "66 / 11 kV". */
export function voltageLabel(v) {
  const kv = String(v ?? '')
    .split(';')
    .map((x) => Number(x) / 1000)
    .filter((x) => Number.isFinite(x) && x > 0);
  return kv.length ? `${kv.map((x) => Number(x.toFixed(2))).join(' / ')} kV` : null;
}

/** A node's own name, else its kind. */
export function nodeName(n) {
  const t = n.meta.tags || {};
  return String(t.name || t.ref || nodeInfo(n.meta.kind).label).slice(0, 80);
}

export function describeCityNode(n) {
  const t = n.meta.tags || {};
  const info = nodeInfo(n.meta.kind);
  const rows = [['Type', info.label]];
  const add = (label, value) => value && rows.push([label, String(value).slice(0, 80)]);
  add('Operator', t.operator);
  add('Carries', servicesOf(t).join(', '));
  add('Voltage', voltageLabel(t.voltage));
  add('Output', t['plant:output:electricity']);
  add('Source of power', t['plant:source']);
  add('Role', t.substation ?? t.street_cabinet);
  add('Height', /^\d+(\.\d+)?$/.test(t.height ?? '') ? `${t.height} m` : t.height);
  add('Reference', t.ref);
  add('Since', t.start_date);
  rows.push(['Source', 'OpenStreetMap']);
  rows.push([
    'Coordinates',
    `${n.position.latitude.toFixed(5)}, ${n.position.longitude.toFixed(5)}`,
  ]);
  const link = osmLink(n);
  const title = nodeName(n);
  return {
    id: n.id,
    title,
    subtitle: title === info.label ? '' : info.label,
    rows,
    links: link ? [link] : [],
  };
}

export function cityNodeSearchText(n) {
  const t = n.meta.tags || {};
  return `${nodeInfo(n.meta.kind).label} ${t.name || ''} ${t.operator || ''} ${t.ref || ''}`;
}
