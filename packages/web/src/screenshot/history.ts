import { useCallback, useReducer } from 'react';

interface State<T> {
  past: T[];
  present: T;
  future: T[];
  /** Snapshot taken when a gesture (drag) begins; committed as one undo step at the end. */
  gestureStart: T | null;
}

type Action<T> =
  | { type: 'set'; next: T }
  | { type: 'transient'; next: T }
  | { type: 'begin' }
  | { type: 'end' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'reset'; value: T };

const LIMIT = 200;

function reducer<T>(s: State<T>, a: Action<T>): State<T> {
  switch (a.type) {
    case 'set':
      if (a.next === s.present) return s;
      return { past: [...s.past, s.present].slice(-LIMIT), present: a.next, future: [], gestureStart: null };
    case 'transient':
      return { ...s, present: a.next };
    case 'begin':
      return { ...s, gestureStart: s.present };
    case 'end': {
      const start = s.gestureStart;
      if (!start || start === s.present) return { ...s, gestureStart: null };
      return { past: [...s.past, start].slice(-LIMIT), present: s.present, future: [], gestureStart: null };
    }
    case 'undo': {
      if (!s.past.length) return s;
      return { past: s.past.slice(0, -1), present: s.past[s.past.length - 1], future: [s.present, ...s.future], gestureStart: null };
    }
    case 'redo': {
      if (!s.future.length) return s;
      return { past: [...s.past, s.present], present: s.future[0], future: s.future.slice(1), gestureStart: null };
    }
    case 'reset':
      return { past: [], present: a.value, future: [], gestureStart: null };
  }
}

/**
 * Undo/redo over immutable snapshots. A drag fires dozens of `transient` updates
 * but becomes ONE undo step (begin → transient… → end), which is what users expect.
 */
export function useHistory<T>(initial: T) {
  const [s, dispatch] = useReducer(reducer<T>, { past: [], present: initial, future: [], gestureStart: null });
  return {
    present: s.present,
    canUndo: s.past.length > 0,
    canRedo: s.future.length > 0,
    set: useCallback((next: T) => dispatch({ type: 'set', next }), []),
    transient: useCallback((next: T) => dispatch({ type: 'transient', next }), []),
    begin: useCallback(() => dispatch({ type: 'begin' }), []),
    end: useCallback(() => dispatch({ type: 'end' }), []),
    undo: useCallback(() => dispatch({ type: 'undo' }), []),
    redo: useCallback(() => dispatch({ type: 'redo' }), []),
    reset: useCallback((value: T) => dispatch({ type: 'reset', value }), []),
  };
}
