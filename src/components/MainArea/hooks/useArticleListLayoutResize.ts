import { useEffect, useState, type CSSProperties, type RefObject } from 'react';
import { settingsManager } from '@/services/settings';
import { LayoutType } from '@/services/settings/types';
import { useLayoutColumnResize } from '@/hooks/useLayoutColumnResize';

const persistArticleListWidth = (width: number) => settingsManager.setArticleListWidth(width);

interface UseArticleListLayoutResizeOptions {
  articleListRef: RefObject<HTMLDivElement>;
  layout: LayoutType;
}

export const useArticleListLayoutResize = ({
  articleListRef,
  layout,
}: UseArticleListLayoutResizeOptions) => {
  const [articleListWidth, setArticleListWidth] = useState(350);

  useEffect(() => {
    const loadSettings = async () => {
      try {
        const width = await settingsManager.getArticleListWidth();
        setArticleListWidth(width);
      } catch (error) {
        console.error('Error loading article list width from settings:', error);
      }
    };

    void loadSettings();
  }, []);

  const { isDragging, handleBorderMouseDown } = useLayoutColumnResize({
    elementRef: articleListRef,
    owner: 'article-list',
    enabled: layout === '3-column',
    width: articleListWidth,
    setWidth: setArticleListWidth,
    persistWidth: persistArticleListWidth,
  });

  const widthStyle: CSSProperties | undefined = layout === '3-column' ? { width: `${articleListWidth}px` } : undefined;
  const showResizeHandle = layout === '3-column';

  return {
    isDragging,
    widthStyle,
    showResizeHandle,
    handleBorderMouseDown,
  };
};
