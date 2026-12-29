import { describe, expect, test } from 'bun:test';
import { TOWER_OBJECT_GAP, TOWER_RIB_MARGIN, TOWER_WIDTH, towerSpot } from './tower';

describe('towerSpot (the daemon plate.py tower_spot, ported)', () => {
    test('a spot both X2D nozzles reach, rib walls and a gap clear of every object', () => {
        const spot = towerSpot([[118, 118, 138, 138]]);
        expect(spot).not.toBeNull();
        const { x, y } = spot!;
        expect(x - TOWER_RIB_MARGIN).toBeGreaterThanOrEqual(20.5);            // the right nozzle's reach
        expect(y + TOWER_WIDTH + TOWER_RIB_MARGIN).toBeLessThanOrEqual(256);
        const c = TOWER_RIB_MARGIN + TOWER_OBJECT_GAP;
        expect(x + TOWER_WIDTH + c <= 118 || y + TOWER_WIDTH + c <= 118 || x - c >= 138 || y - c >= 138).toBe(true);
        // Same answer as the Python search for the same plate (the back left corner, moved into reach).
        expect(spot).toEqual({ x: 33.5, y: 208 });
    });

    test('a full bed has no spot', () => {
        expect(towerSpot([[0, 0, 256, 256]])).toBeNull();
    });
});
