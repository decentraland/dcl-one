import { Component, type ErrorInfo, type ReactNode } from 'react';

type Props = {
  name: string;
  resetKeys?: unknown[];
  fallback: ReactNode;
  children: ReactNode;
};

type State = {
  hasError: boolean;
};

/**
 * Contains a throw during render or in an effect to its own subtree, so a bad file costs its preview only.
 * Twin of Creator Hub's `renderer/src/components/ErrorBoundary` (the package rules out sharing): port fixes across.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`[ErrorBoundary:${this.props.name}]`, error, info.componentStack);
  }

  componentDidUpdate(prevProps: Props, prevState: State) {
    // Only an error that was already showing may be cleared: when the key change and the throw
    // land in the same update, a reset here would render the failing subtree a second time.
    if (
      prevState.hasError &&
      this.state.hasError &&
      haveKeysChanged(prevProps.resetKeys, this.props.resetKeys)
    ) {
      this.setState({ hasError: false });
    }
  }

  render() {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

function haveKeysChanged(prev: unknown[] = [], next: unknown[] = []) {
  return prev.length !== next.length || prev.some((key, index) => !Object.is(key, next[index]));
}
