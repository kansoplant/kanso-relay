/**
 * `@kanso-relay/shared` — types và hằng số dùng chung cho API, Web và
 * client agent. Chỉ type + hằng số, không runtime dependency.
 * (Worker B, M1 — thay thế placeholder tối thiểu của Worker C.)
 */
export * from './types';
export * from './constants';
export * from './ui-contract';
export * from './message-envelope';
export * from './asset-types';
export * from './local-node-contract';
export * from './local-node-contract-validation';
export * from './local-node-pool-contract';
export * from './local-node-pool-validation';
