
describe('--line deprecation notice', () => {
  it('spots --line and --line=, not --pipeline or other flags', async () => {
    const { usesLineFlag } = await import('../src/cli/deprecated-names');
    expect(usesLineFlag(['gate', 'S1', '--line', 'security'])).toBe(true);
    expect(usesLineFlag(['gate', 'S1', '--line=security'])).toBe(true);
    expect(usesLineFlag(['gate', 'S1', '--pipeline', 'security'])).toBe(false);
    expect(usesLineFlag(['gate', '--lines'])).toBe(false);
  });

  it('prints the notice once, to stderr', async () => {
    jest.resetModules();
    const { noteDeprecatedLineFlag } = await import('../src/cli/deprecated-names');
    const write = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      noteDeprecatedLineFlag(['--pipeline', 'a']);
      expect(write).not.toHaveBeenCalled();
      noteDeprecatedLineFlag(['--line', 'a']);
      noteDeprecatedLineFlag(['--line', 'a']);
      expect(write).toHaveBeenCalledTimes(1);
      expect(String(write.mock.calls[0][0])).toContain('`--line` is now `--pipeline`');
    } finally {
      write.mockRestore();
    }
  });
});
