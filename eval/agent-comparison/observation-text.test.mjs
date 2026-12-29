import {test} from 'node:test';
import assert from 'node:assert/strict';
import {observationTextValues} from './observation-text.mjs';

test('plain JSON, arrays and unwrapped strings keep existing observation behavior',()=>{
 const text=JSON.stringify([{text:'Observed source quotation'}]);
 assert.ok(observationTextValues(text).includes('Observed source quotation'));
 assert.ok(observationTextValues(text).includes(text));
 assert.deepEqual(observationTextValues('plain text'),['plain text']);
});

test('arbitrary prose, malformed wrappers and error text are not decoded',()=>{
 for(const text of ['prose {"text":"invented"}','tab: nope\n\n{"text":"invented"}','tab: 123\n\nTimeoutError: failed', 'tab: 123\n\n{"text":"unfinished']){
  assert.deepEqual(observationTextValues(text),[text]);
 }
});
