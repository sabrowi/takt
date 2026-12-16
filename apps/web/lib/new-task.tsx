'use client';
import { createContext, useContext } from 'react';

/** Lets any page open the shell's "Task baru" dialog (board "+" buttons), optionally preset to a project. */
export const NewTaskCtx = createContext<(opts?: { projectId?: string }) => void>(() => undefined);
export const useNewTask = () => useContext(NewTaskCtx);
