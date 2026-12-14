// idea: see ../jetbrains.ts.
import { cli } from '../../lib/generator.ts';
import { jetbrains } from '../jetbrains.ts';

const generator = jetbrains('idea', 'IIU');

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
