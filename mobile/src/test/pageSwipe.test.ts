import test from 'node:test';
import assert from 'node:assert/strict';
import { pageSwipe } from '../lib/pageSwipe';

const fit = { clientWidth: 360, scrollWidth: 364, scrollLeft: 0 };
test('左右划屏方向与最小距离', () => {
  assert.equal(pageSwipe(-50, 0, fit), 1);
  assert.equal(pageSwipe(50, -20, fit), -1);
  assert.equal(pageSwipe(-49, 0, fit), 0);
});
test('拒绝纵向与斜向滚动，包括斜率临界值', () => {
  assert.equal(pageSwipe(-81, 60, fit), 0);
  assert.equal(pageSwipe(50, -120, fit), 0);
  assert.equal(pageSwipe(-82, 60, fit), 1);
});
test('放大后仅允许从对应边缘向外翻页', () => {
  const zoom = { ...fit, scrollWidth: 720 };
  for (const dx of [-120, 120]) assert.equal(pageSwipe(dx, 0, { ...zoom, scrollLeft: 80 }), 0);
  assert.equal(pageSwipe(-120, 0, zoom), 0);
  assert.equal(pageSwipe(120, 0, zoom), -1);
  const right = { ...zoom, scrollLeft: 359.5 };
  assert.equal(pageSwipe(-120, 0, right), 1);
  assert.equal(pageSwipe(120, 0, right), 0);
});
