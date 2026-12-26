// hooks/useAuth.js
'use client';
import { createContext, createElement, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import apiClient from '@/lib/api';
import { getUserFacingErrorMessage, isAuthenticationError } from '@/lib/apiErrors';

const AuthContext = createContext(null);

export const SESSION_EXPIRED_FLAG = 'plantplotter:session-expired';

const getUserWithDisplayName = (userData = {}) => ({
  ...userData,
  displayName: userData.username || userData.name || userData.email,
  username: userData.username || userData.name || 'User'
});

export const AuthProvider = ({ children }) => {
  const value = useAuthState();
  return createElement(AuthContext.Provider, { value }, children);
};

function useAuthState() {
  const router = useRouter();
  const [user, setCurrentUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  // Only profile reads share a signal. End their lifetime on a session change.
  const profileRequests = useRef(null);
  const resetProfileRequests = useCallback(() => {
    profileRequests.current?.abort();
    profileRequests.current = new AbortController();
    return profileRequests.current.signal;
  }, []);

  // Tracks whether the user was authenticated during this tab's lifetime.
  // We only show "Your session expired" if a real, established session was lost —
  // not on the initial cookie check for an anonymous visitor.
  const hadActiveSessionRef = useRef(false);
  const setUser = useCallback(nextUser => {
    // An expiry event can arrive before React runs passive effects.
    hadActiveSessionRef.current = Boolean(nextUser);
    setCurrentUser(nextUser);
  }, []);

  // Function to fetch fresh user profile from API
  const fetchUserProfile = useCallback(async (skipLoading = false, suppressAuthExpired = false) => {
    const { signal } = profileRequests.current;
    try {
      if (!skipLoading) {
        setLoading(true);
      }
      
      // Check if getProfile method exists
      if (!apiClient.getProfile) {
        throw new Error('getProfile method not found in apiClient');
      }
      
      const userData = await apiClient.getProfile({ suppressAuthExpired, signal });
      if (signal.aborted) return null;
      
      if (!userData) {
        return null;
      }
      
      // Ensure user object has proper display fields
      const userWithDisplayName = getUserWithDisplayName(userData);
      
      setUser(userWithDisplayName);
      
      return userWithDisplayName;
      
    } catch (error) {
      if (signal.aborted) return null;
      // Handle authentication errors
      if (isAuthenticationError(error)) {
        if (suppressAuthExpired) {
          apiClient.clearLegacyAuthStorage();
        } else {
          apiClient.clearUserSessionStorage();
        }
        setUser(null);

        if (!suppressAuthExpired && typeof window !== 'undefined') {
          if (error.code === 'TOKEN_EXPIRED') {
            try {
              window.sessionStorage.setItem(SESSION_EXPIRED_FLAG, '1');
            } catch (storageError) {
              // sessionStorage may be unavailable; fall through silently
            }
          }

          if (window.location.pathname !== '/login') {
            router.replace('/login');
          }
        }

        if (!suppressAuthExpired) {
          throw error;
        }
      }

      return null;
    } finally {
      if (!skipLoading && !signal.aborted) {
        setLoading(false);
      }
    }
  }, [router, setUser]);

  useEffect(() => {
    const signal = resetProfileRequests();

    // Startup detection is silent and may only update state while still current.
    const initializeAuth = async () => {
      try {
        apiClient.clearLegacyAuthStorage();
        const userData = await apiClient.getProfile({
          suppressAuthExpired: true,
          signal
        });
        if (!signal.aborted && userData) {
          setUser(getUserWithDisplayName(userData));
        }
      } catch (err) {
        if (!signal.aborted && isAuthenticationError(err)) {
          setUser(null);
        }
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    };

    initializeAuth();
    return () => profileRequests.current?.abort();
  }, [resetProfileRequests, setUser]);

  useEffect(() => {
    const handleAuthExpired = () => {
      resetProfileRequests();
      const wasAuthenticated = hadActiveSessionRef.current;
      setUser(null);
      setError(null);
      setLoading(false);

      // Only flag "session expired" if the user actually had a live session.
      // A 401 during the initial cookie check for an anonymous visitor
      // should NOT surface a session-expired banner.
      if (wasAuthenticated && typeof window !== 'undefined') {
        try {
          window.sessionStorage.setItem(SESSION_EXPIRED_FLAG, '1');
        } catch (storageError) {
          // sessionStorage may be unavailable; fall through silently
        }
      }

      if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
        router.replace('/login');
      }
    };

    window.addEventListener('plantplotter:auth-expired', handleAuthExpired);
    return () => window.removeEventListener('plantplotter:auth-expired', handleAuthExpired);
  }, [router, resetProfileRequests, setUser]);

  const login = async (email, password) => {
    const signal = resetProfileRequests();
    try {
      setError(null);
      setLoading(true);
      
      const response = await apiClient.login(email, password);
      signal.throwIfAborted();
      // After successful login, fetch fresh profile data
      const freshUser = await fetchUserProfile(true);
      signal.throwIfAborted();
      if (!freshUser) {
        // Fallback to response data if profile fetch fails
        const userWithDisplayName = getUserWithDisplayName(response.user);
        setUser(userWithDisplayName);
      }
      
      return response;
    } catch (error) {
      if (!signal.aborted) setError(getUserFacingErrorMessage(error));
      throw error;
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  };

  const register = async (name, email, password) => {
    const signal = resetProfileRequests();
    try {
      setError(null);
      setLoading(true);
      
      // Pending signup is not an authenticated user.
      return await apiClient.register(name, email, password);
    } catch (error) {
      if (!signal.aborted) setError(getUserFacingErrorMessage(error));
      throw error;
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  };

  const verifySignup = async (pending, code) => {
    const signal = resetProfileRequests();
    setLoading(true);
    try {
      const response = await apiClient.verifySignup(pending, code);
      signal.throwIfAborted();
      setUser(getUserWithDisplayName(response.user));
      setError(null);
      return response;
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  };

  const updateProfile = async (profileData) => {
    try {
      setError(null);
      const signal = profileRequests.current.signal;
      const response = await apiClient.updateProfile(profileData);
      if (signal.aborted) return response;
      
      // Fetch fresh data after update to ensure sync
      await fetchUserProfile(true);
      
      return response;
    } catch (error) {
      setError(getUserFacingErrorMessage(error));
      throw error;
    }
  };

  const deleteAccount = async (password) => {
    try {
      setError(null);
      const response = await apiClient.deleteAccount(password);
      resetProfileRequests();
      setLoading(false);
      apiClient.clearUserSessionStorage();
      setUser(null);
      if (typeof window !== 'undefined') {
        try {
          window.sessionStorage.removeItem(SESSION_EXPIRED_FLAG);
        } catch (storageError) {
          // ignore
        }
      }
      router.replace('/');
      return response;
    } catch (error) {
      setError(getUserFacingErrorMessage(error));
      throw error;
    }
  };

  const logout = async () => {
    try {
      await apiClient.logout();
      resetProfileRequests();
      setLoading(false);
      setUser(null);
      setError(null);
      if (typeof window !== 'undefined') {
        try {
          window.sessionStorage.removeItem(SESSION_EXPIRED_FLAG);
        } catch (storageError) {
          // ignore
        }
      }
    } catch (err) {
      console.error('Logout error:', err);
      setError(getUserFacingErrorMessage(err));
      throw err;
    }
  };

  const clearError = useCallback(() => setError(null), []);

  return {
    user,
    login,
    register,
    verifySignup,
    updateProfile,
    deleteAccount,
    logout,
    loading,
    error,
    clearError,
    isAuthenticated: !!user,
    refreshProfile: fetchUserProfile
  };
}

export const useAuth = () => {
  const context = useContext(AuthContext);
  
  if (context === null) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  
  return context;
};
