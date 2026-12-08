import { useCallback, useEffect, useRef, useState } from 'react';

type UseCounterOptions = {
  interval?: number;
  target?: number;
  onComplete?: () => void;
};

export const useCounter = (initialValue: number = 0, options: UseCounterOptions = {}) => {
  const { interval = 1000, onComplete, target = 0 } = options;
  const [count, setCount] = useState(initialValue);
  const [isActive, setIsActive] = useState(false);
  const onCompleteRef = useRef(onComplete);

  const isCountingUp = initialValue < target;
  const step = isCountingUp ? 1 : -1;

  useEffect(() => {
    onCompleteRef.current = onComplete;
  }, [onComplete]);

  const start = useCallback((value?: number) => {
    if (value !== undefined) {
      setCount(value);
    }
    setIsActive(true);
  }, []);

  const stop = useCallback(() => {
    setIsActive(false);
  }, []);

  const reset = useCallback(
    (value: number = initialValue) => {
      setCount(value);
      setIsActive(false);
    },
    [initialValue],
  );

  useEffect(() => {
    if (!isActive) return;

    const intervalId = setInterval(() => {
      setCount(value => {
        const alreadyAtTarget = isCountingUp ? value >= target : value <= target;
        if (alreadyAtTarget) {
          setIsActive(false);
          onCompleteRef.current?.();
          return target;
        }

        const newValue = value + step;
        const reachedTarget = isCountingUp ? newValue >= target : newValue <= target;

        if (reachedTarget) {
          setIsActive(false);
          onCompleteRef.current?.();
          return target;
        }

        return newValue;
      });
    }, interval);

    return () => {
      clearInterval(intervalId);
    };
  }, [isActive, interval, step, target, isCountingUp]);

  return {
    count,
    start,
    stop,
    reset,
    isActive,
  };
};
