const passthrough = (value: string) => value;

const chalk = {
  blue: passthrough,
  magenta: passthrough,
  cyan: passthrough,
  green: passthrough,
  red: passthrough,
  yellow: passthrough,
  bold: passthrough,
  dim: passthrough,
  hex: () => passthrough,
};

export default chalk;
