import { nanoid } from 'nanoid';

export const newMapId = (): string => nanoid(21);
export const NODE_ID_LENGTH = 10;
export const newNodeId = (): string => nanoid(NODE_ID_LENGTH);
