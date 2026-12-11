#!/usr/bin/env node
import { runCLI } from '../lib/launcher.mjs';

process.exit(runCLI(process.argv.slice(2)));
