#!/usr/bin/env node
import process from 'node:process'
import { runWeb } from '../gateways/web/command.js'
import { errorMessage } from '../util/errors.js'

runWeb().catch((error: unknown) => {
  console.error(errorMessage(error))
  process.exitCode = 1
})
