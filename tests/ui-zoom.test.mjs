import test from 'node:test'
import assert from 'node:assert/strict'
import { clampUiScale, stepUiScale } from '../src/uiZoom.js'

test('zoom steps match the displayed percentage and stay within the desktop range', () => {
  assert.equal(stepUiScale(1, 1), 1.1)
  assert.equal(stepUiScale(1, -1), 0.9)
  assert.equal(stepUiScale(1.6, 1), 1.6)
  assert.equal(stepUiScale(0.7, -1), 0.7)
  assert.equal(stepUiScale(stepUiScale(1, -1), 1), 1)
})

test('a stale saved zoom value cannot break the layout', () => {
  assert.equal(clampUiScale('bad'), 1)
  assert.equal(clampUiScale('4'), 1.6)
  assert.equal(clampUiScale('0.2'), 0.7)
})
