// Installed only in the synthetic reader process, never in a real client.
globalThis.fetch = async () => {
  throw new Error('Network access is disabled for the offline handoff reader.');
};
