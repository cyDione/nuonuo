/** Lightweight shared queries used by Sidebar/More and their dedicated pages without coupling page bundles. */
import { useQuery } from '@tanstack/react-query'
import { api, type FeedItem, type IdeaBatch, type IdeaSettings } from './api'

export const useFeed = () =>
  useQuery({ queryKey: ['feed'], queryFn: () => api.get<{ items: FeedItem[]; unseen: number }>('/feed') })

export const useIdeas = () =>
  useQuery({ queryKey: ['ideas'], queryFn: () => api.get<{ batch: IdeaBatch | null; settings: IdeaSettings }>('/ideas') })
