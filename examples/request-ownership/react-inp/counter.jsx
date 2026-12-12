import { useState } from 'react';
import { createRoot } from 'react-dom/client';

function PrivateCounterCanary() {
  const [count, setCount] = useState(0);

  function PrivateHandlerCanary(event) {
    window.trustedClick = event.nativeEvent.isTrusted;
    const until = performance.now() + 120;
    while (performance.now() < until) {
      // Give Chrome a slow interaction, as in the original example.
    }
    setCount(count + 1);
  }

  return (
    <button
      type="button"
      id="private-target-canary"
      onClick={PrivateHandlerCanary}
    >
      Run an interaction ({count})
    </button>
  );
}

export function mount() {
  const root = createRoot(document.getElementById('root'));
  root.render(<PrivateCounterCanary />);
  return () => root.unmount();
}
