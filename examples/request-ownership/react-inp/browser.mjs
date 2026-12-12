import { install } from 'react-inp-blame';

const params = new URLSearchParams(location.search);
const mode = params.get('mode');
const fault = params.get('fault');

// Install before importing telemetry or React DOM. Collection is
// explicitly enabled for this local test page.
const runtime = install({
  sampleRate: 1,
  devtoolsTrack: false,
  labels: 'attributes',
  overlay: false,
  debugGlobal: false,
});
const { startTelemetry, observedInp } = await import('./telemetry.mjs');
startTelemetry(mode, fault);
const { mount } = await import('./counter.jsx');
mount();

const eventTimings = [];
const observer = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    if (entry.interactionId) {
      const { name, interactionId, duration, startTime } = entry;
      eventTimings.push({ name, interactionId, duration, startTime });
    }
  }
});
observer.observe({ type: 'event', durationThreshold: 16, buffered: true });

const read = () => {
  const report = runtime.last();
  return {
    trustedClick: window.trustedClick,
    timeOrigin: performance.timeOrigin,
    eventTimings,
    report: report && {
      interactionId: report.interactionId,
      startTime: report.start,
      duration: report.duration,
      reactStatus: report.reactStatus,
    },
    observedInp,
  };
};

window.testPage = { read };
document.addEventListener('visibilitychange', (event) => {
  if (document.visibilityState === 'hidden') {
    sessionStorage.setItem(
      'before-navigation',
      JSON.stringify({
        ...read(),
        hidden: true,
        trustedVisibilityEvent: event.isTrusted,
      }),
    );
  }
});
