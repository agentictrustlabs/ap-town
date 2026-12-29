/** @type {typeof import('../descriptor.js').DESCRIPTOR_TYPE} */
export const DESCRIPTOR_TYPE = 'ap.town-descriptor.v1';
/** @type {typeof import('../descriptor.js').DESCRIPTOR_PATH} */
export const DESCRIPTOR_PATH = '/.well-known/ap-town.json';

/** @type {typeof import('../descriptor.js').canonical} */
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    const object = /** @type {Record<string, unknown>} */ (value);
    return '{' + Object.keys(object).filter(key => object[key] !== undefined).sort()
      .map(key => JSON.stringify(key) + ':' + canonical(object[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
