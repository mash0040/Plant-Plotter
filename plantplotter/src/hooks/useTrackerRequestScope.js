'use client';
import { useLayoutEffect, useMemo } from 'react';

function createRequestScope(scopeKey) {
  let isActive = false;
  let requestSequence = 0;

  return {
    key: scopeKey,
    activate() { isActive = true; },
    deactivate() { isActive = false; requestSequence += 1; },
    isActive: () => isActive,
    startRequest() {
      const sequence = ++requestSequence;
      return () => isActive && sequence === requestSequence;
    }
  };
}

// Returning to the same garden still starts a distinct selection lifetime.
export default function useTrackerRequestScope(scopeKey) {
  const scope = useMemo(() => createRequestScope(scopeKey), [scopeKey]);

  useLayoutEffect(() => {
    scope.activate();
    return () => scope.deactivate();
  }, [scope]);

  return scope;
}
