'use client';
import { createContext, useContext } from 'react';

export interface Me {
  id: string;
  email: string;
  name: string;
  globalRole: 'admin' | 'user';
}
export const MeCtx = createContext<Me | null>(null);
export const useMe = () => useContext(MeCtx);
export const isAdmin = (me: Me | null) => me?.globalRole === 'admin';
