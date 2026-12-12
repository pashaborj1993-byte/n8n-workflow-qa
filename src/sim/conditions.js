// IF / Filter / Switch condition evaluation, for both the v2+ "conditions" format and the older v1 format.
import { evaluate } from './expressions.js';

const isEmptyValue = (v) =>
  v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0) ||
  (typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && Object.keys(v).length === 0);

const toNum = (v) => (typeof v === 'number' ? v : v === '' || v === null || v === undefined ? NaN : Number(v));
const toBool = (v) => v === true || v === 'true' || v === 1 || v === '1';
const toDate = (v) => (v instanceof Date ? v : new Date(v)).getTime();

function compare(type, operation, left, right, caseSensitive) {
  const s = (v) => {
    const str = v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return caseSensitive ? str : str.toLowerCase();
  };
  switch (operation) {
    case 'exists': return left !== undefined && left !== null;
    case 'notExists': return left === undefined || left === null;
    case 'empty': case 'isEmpty': return isEmptyValue(left);
    case 'notEmpty': case 'isNotEmpty': return !isEmptyValue(left);
    case 'true': return toBool(left);
    case 'false': return !toBool(left);
  }
  if (type === 'number') {
    const a = toNum(left), b = toNum(right);
    switch (operation) {
      case 'equals': case 'equal': return a === b;
      case 'notEquals': case 'notEqual': return a !== b;
      case 'gt': case 'larger': return a > b;
      case 'lt': case 'smaller': return a < b;
      case 'gte': case 'largerEqual': return a >= b;
      case 'lte': case 'smallerEqual': return a <= b;
    }
  }
  if (type === 'boolean') {
    switch (operation) {
      case 'equals': case 'equal': return toBool(left) === toBool(right);
      case 'notEquals': case 'notEqual': return toBool(left) !== toBool(right);
    }
  }
  if (type === 'dateTime') {
    const a = toDate(left), b = toDate(right);
    switch (operation) {
      case 'equals': return a === b;
      case 'notEquals': return a !== b;
      case 'after': return a > b;
      case 'before': return a < b;
      case 'afterOrEquals': return a >= b;
      case 'beforeOrEquals': return a <= b;
    }
  }
  if (type === 'array') {
    const arr = Array.isArray(left) ? left : [];
    switch (operation) {
      case 'contains': return arr.some((x) => s(x) === s(right));
      case 'notContains': return !arr.some((x) => s(x) === s(right));
      case 'lengthEquals': return arr.length === toNum(right);
      case 'lengthNotEquals': return arr.length !== toNum(right);
      case 'lengthGt': return arr.length > toNum(right);
      case 'lengthLt': return arr.length < toNum(right);
      case 'lengthGte': return arr.length >= toNum(right);
      case 'lengthLte': return arr.length <= toNum(right);
    }
  }
  // string (and fallback)
  switch (operation) {
    case 'equals': case 'equal': return s(left) === s(right);
    case 'notEquals': case 'notEqual': return s(left) !== s(right);
    case 'contains': return s(left).includes(s(right));
    case 'notContains': return !s(left).includes(s(right));
    case 'startsWith': return s(left).startsWith(s(right));
    case 'notStartsWith': return !s(left).startsWith(s(right));
    case 'endsWith': return s(left).endsWith(s(right));
    case 'notEndsWith': return !s(left).endsWith(s(right));
    case 'regex': return regex(right, caseSensitive).test(String(left ?? ''));
    case 'notRegex': return !regex(right, caseSensitive).test(String(left ?? ''));
  }
  throw new Error(`Unsupported condition operation "${type}.${operation}"`);
}

function regex(pattern, caseSensitive) {
  const m = String(pattern).match(/^\/(.*)\/([gimsuy]*)$/s);
  return m ? new RegExp(m[1], m[2]) : new RegExp(String(pattern), caseSensitive ? '' : 'i');
}

/** Evaluates a v2+ "filter" value ({ conditions: [...], combinator, options }) for one item. */
export function matchFilter(filter, run, scope) {
  if (!filter) return true;
  const caseSensitive = filter.options?.caseSensitive !== false;
  const list = filter.conditions || [];
  if (!list.length) return true;
  const results = list.map((c) => {
    const op = c.operator || { type: 'string', operation: 'equals' };
    const left = evaluate(c.leftValue, run, scope);
    const right = op.singleValue ? undefined : evaluate(c.rightValue, run, scope);
    return compare(op.type || 'string', op.operation, left, right, caseSensitive);
  });
  return (filter.combinator || 'and') === 'or' ? results.some(Boolean) : results.every(Boolean);
}

/** IF/Filter node parameters (v1 or v2+). */
export function matchConditions(params, version, run, scope) {
  const c = params.conditions;
  if (c && Array.isArray(c.conditions)) {
    const opts = { ...c, options: { ...(c.options || {}), caseSensitive: params.options?.ignoreCase ? false : c.options?.caseSensitive } };
    return matchFilter(opts, run, scope);
  }
  // v1: { conditions: { string: [{ value1, operation, value2 }], number: [...], boolean: [...] }, combineOperation }
  const results = [];
  for (const type of ['string', 'number', 'boolean', 'dateTime']) {
    for (const cond of c?.[type] || []) {
      const left = evaluate(cond.value1, run, scope);
      const right = evaluate(cond.value2, run, scope);
      const opMap = { isEmpty: 'empty', isNotEmpty: 'notEmpty', equal: 'equals', notEqual: 'notEquals' };
      results.push(compare(type, opMap[cond.operation] || cond.operation || 'equals', left, right, true));
    }
  }
  if (!results.length) return true;
  return params.combineOperation === 'any' ? results.some(Boolean) : results.every(Boolean);
}
