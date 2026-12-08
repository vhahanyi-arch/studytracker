import {test} from 'node:test';import assert from 'node:assert/strict';
import {parseUnit,sameDimensions} from '@/lib/physics-marking-engine';
import {compareNumeric} from '@/lib/physics-marking-engine';
const units=['N','kg m s⁻²','kg·m·s⁻²','kg.m/s²','kg m/s^2','kg*m*s^-2','kg*m/(s^2)','kg m s-2'];
for(let n=1;n<=100;n++)for(const unit of units)test('force units '+n+' '+unit,()=>{
 assert.equal(compareNumeric(n+' '+unit,{accepted:[n+' N'],unitRequired:true,relativeTolerance:0,absoluteTolerance:0,range:null}).result,'match');
});
const pairs=[['J','N*m'],['W','J/s'],['V','W/A'],['Ω','V/A'],['Pa','N/m^2'],['C','A*s'],['F','C/V'],['T','N/(A*m)'],['Wb','V*s'],['Hz','1/s']];
for(const [a,b] of pairs)test('dimensions '+a+' = '+b,()=>assert.ok(sameDimensions(parseUnit(a),parseUnit(b))));
test('prefix scaling',()=>assert.equal(parseUnit('kN').scale,1000));
test('squared prefix scaling',()=>assert.equal(parseUnit('cm²').scale,.0001));
test('case sensitive prefixes',()=>assert.notEqual(parseUnit('mN').scale,parseUnit('MN').scale));
test('incompatible dimension',()=>assert.ok(!sameDimensions(parseUnit('N'),parseUnit('J'))));
for(const bad of ['banana','m//s','m/(s','m^','m^1.5','°C'])test('unsupported unit '+bad,()=>assert.throws(()=>parseUnit(bad)));
test('compound denominators keep every following unit in the denominator',()=>{
 assert.ok(sameDimensions(parseUnit('J / kg K'),parseUnit('J kg^-1 K^-1')));
 assert.equal(parseUnit('J / kg K').scale,parseUnit('J kg^-1 K^-1').scale);
});
test('cross-unit alternatives do not blow up absolute tolerance',()=>{
 const rule={accepted:['18 mJ','0.018 J'],unitRequired:true,relativeTolerance:0,absoluteTolerance:0.5,range:null};
 assert.notEqual(compareNumeric('0.4 J',rule).result,'match');
 assert.equal(compareNumeric('0.0184 J',rule).result,'match');
});
test('Bq vs Hz, angles vs dimensionless, %, T/f prefixes and thousands commas',()=>{
 assert.ok(!sameDimensions(parseUnit('Hz'),parseUnit('Bq')));
 assert.ok(!sameDimensions(parseUnit('°'),parseUnit('1')));
 assert.ok(!sameDimensions(parseUnit('rad'),parseUnit('1')));
 assert.ok(!sameDimensions(parseUnit('%'),parseUnit('1')));
 assert.equal(compareNumeric('75%',{accepted:['75%'],unitRequired:true,relativeTolerance:0,absoluteTolerance:0,range:null}).result,'match');
 assert.equal(parseUnit('THz').scale,1e12);
 assert.equal(parseUnit('fm').scale,1e-15);
 assert.equal(compareNumeric('1,200 m',{accepted:['1200 m'],unitRequired:true,relativeTolerance:0,absoluteTolerance:0,range:null}).result,'match');
});
