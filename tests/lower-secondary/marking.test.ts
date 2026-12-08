import {test} from 'node:test';import assert from 'node:assert/strict';
import {answerMatches} from '@/lib/lower-secondary-question-engine';

// answerMatches marks every Stage 7-9 practice answer. It had no tests.

test('spacing, case and minus-sign style do not matter',()=>{
 assert.ok(answerMatches(' -12 ',['−12']));assert.ok(answerMatches('3X + 2',['3x+2']));assert.ok(answerMatches('3x+2',['3x + 2']));
});

test('numbers compare by value',()=>{
 assert.ok(answerMatches('8.50',['8.5']));assert.ok(answerMatches('0.30',['0.3']));assert.ok(!answerMatches('8.6',['8.5']));
});

test('a wrong answer is wrong',()=>{assert.ok(!answerMatches('13',['12']));assert.ok(!answerMatches('',['12']));});

// Before the fix, tidy() stripped the space and "2 1/3" became "21/3".
test('a mixed number is not confused with an improper fraction',()=>{
 assert.ok(answerMatches('2 1/3',['2 1/3']));
 assert.ok(answerMatches('2  1/3',['2 1/3']));
 assert.ok(!answerMatches('21/3',['2 1/3']),'twenty-one thirds is 7, not 2 1/3');
 assert.ok(!answerMatches('2 1/3',['21/3']));
});

test('ordered lists compare their numbers in order',()=>{
 assert.ok(answerMatches('-7, -2, 0, 3',['-7,-2,0,3']));assert.ok(answerMatches('−7 < −2 < 0 < 3',['-7,-2,0,3']));
 assert.ok(!answerMatches('3, 0, -2, -7',['-7,-2,0,3']));
});

// The answer box says a unit may be included; before this, "37.7 cm" was marked wrong.
test('a numeric answer may carry its unit or currency sign',()=>{
 for(const typed of ['37.7 cm','37.7cm','R37.7','37.7 m²','37.7 cm^3','37.7%','37.7 km/h','37.7 degrees']) assert.ok(answerMatches(typed,['37.7']),typed);
 assert.ok(!answerMatches('37.8 cm',['37.7']));
 assert.ok(!answerMatches('2x',['2']),'a variable is not a unit');
 assert.ok(!answerMatches('2 cm',['2x']));
});

test('coordinates compare in order',()=>{assert.ok(answerMatches('(5, 3)',['(5,3)']));assert.ok(!answerMatches('(3,5)',['(5,3)']));});

// A fixed 0.0001 slack accepted 0.0000032 for 0.000032: ten times too small.
test('small answers are compared relative to their size',()=>{
 assert.ok(!answerMatches('0.0000032',['0.000032']));assert.ok(answerMatches('0.000032',['0.000032']));
 assert.ok(answerMatches('0.3333',['0.3333333333']));assert.ok(answerMatches('0',['0']));assert.ok(!answerMatches('0.001',['0']));
});

test('negative currency, standard form, integer rounding, swapped assignments and reversed inequalities',()=>{
 assert.ok(answerMatches('-R20',['-20']));
 assert.ok(answerMatches('−R20',['-20']));
 assert.ok(!answerMatches('320000',['3.2 × 10^5']),'ordinary number must not pass a standard-form question');
 assert.ok(answerMatches('3.2 x 10^(-5)',['3.2 × 10^-5']));
 assert.ok(answerMatches('3.2 × 10⁵',['3.2 × 10^5']));
 assert.ok(!answerMatches('5432',['5430']),'unrounded integer must not pass rounding');
 assert.ok(!answerMatches('1849000',['1850000']));
 assert.ok(answerMatches('5430',['5430']));
 assert.ok(!answerMatches('y = 3, x = -2',['x = 3, y = -2']));
 assert.ok(!answerMatches('-7 > -2 > 0 > 3',['-7,-2,0,3']));
});
