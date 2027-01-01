import { readFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { generateChallenges, decodeDetector, supportsSharedDetector, analyzeSharedOutputs } from '../vendor/dubias/offline.mjs';

const bank = JSON.parse(readFileSync(new URL('../vendor/dubias/bank.json', import.meta.url), 'utf8'));
const detector = decodeDetector(readFileSync(new URL('../vendor/dubias/shared_detector.bin', import.meta.url)));
if (!supportsSharedDetector(bank, detector)) throw new Error('Incompatible Dubias bank');

// Validate the local bank before spending quota. Only synthetic replies reach this worker.
const challenges = generateChallenges(3);
parentPort.postMessage({ challenges, bank: bank.built_at });
parentPort.once('message', answers => {
  const outputs = challenges.map(({ expected_count }, i) => ({ expected_count, text: answers[i] }));
  const result = analyzeSharedOutputs(outputs, bank, detector, { allowPartial: false });
  parentPort.postMessage({ candidate: result.prediction || null, probability: result.probability,
    replay: Boolean(result.replay), valid: result.used_outputs === 3 && result.probability_status === 'reference_calibrated' });
});
