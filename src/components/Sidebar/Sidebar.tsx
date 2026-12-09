import React, { useState, useEffect, useRef, useCallback } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { FeedList } from './FeedList';
import { TagManager } from './TagManager';
import { SmartViews } from './SmartViews';
import { SidebarWidgets } from './SidebarWidgets';
import { BottomWidget } from './BottomWidget';
import { SectionTitle, type SidebarSectionId } from './SectionTitle';
import { settingsManager } from '@/services/settings';
import { isOpenAddFeedShortcut, keybindingService } from '@/services/shortcuts/shortcutService';
import { useLayoutColumnResize } from '@/hooks/useLayoutColumnResize';
import { startWindowDrag } from '@/services/ui/windowDrag';
import { abortSidebarListDrag } from './sidebarListDrag';
import { resolveHoveredSidebarSection } from './sidebarSectionHover';
import { SidebarSyncStatus } from './SidebarSyncIndicator';
import { handleSidebarNavKeyDown } from './sidebarKeyboardNav';
import { SidebarGlideHighlight } from './SidebarGlideHighlight';
import './Sidebar.css';

const persistSidebarWidth = (width: number) => settingsManager.setSidebarWidth(width);

const SidebarSection: React.FC<{
  sectionId: SidebarSectionId;
  expanded: boolean;
  pointerInside: boolean;
  children: React.ReactNode;
}> = ({ sectionId, expanded, pointerInside, children }) => {
  return (
    <div
      className={`sidebar-section${expanded ? ' is-expanded' : ''}${pointerInside ? ' is-pointer-inside' : ''}`}
      data-component="sidebar-section"
      data-section={sectionId}
      data-pointer-inside={pointerInside ? 'true' : 'false'}
    >
      {children}
    </div>
  );
};

export { formatFeedRefreshStatus, type FeedRefreshStatusInput } from './SidebarSyncIndicator';

export const Sidebar = React.memo(function Sidebar() {
  const [showAddModal, setShowAddModal] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(300);
  const [sidebarLibrary, setSidebarLibrary] = useState({ title: 'Library', visible: true });
  const [libraryExpanded, setLibraryExpanded] = useState(true);
  const [stationsExpanded, setStationsExpanded] = useState(true);
  const [hoveredSection, setHoveredSection] = useState<SidebarSectionId | null>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const { isDragging, handleBorderMouseDown } = useLayoutColumnResize({
    elementRef: sidebarRef,
    owner: 'sidebar',
    width: sidebarWidth,
    setWidth: setSidebarWidth,
    persistWidth: persistSidebarWidth,
  });

  // Keyboard shortcut: Cmd+N to open add feed modal
  useEffect(() => {
    return keybindingService.register({
      type: 'keydown',
      priority: 15,
      handler: (e: KeyboardEvent) => {
        if (isOpenAddFeedShortcut(e)) {
          e.preventDefault();
          setShowAddModal(true);
        }
      },
    });
  }, []);

  useEffect(() => {
    if (!window.kijiAPI?.onAppMenuCommand) {
      return;
    }

    return window.kijiAPI.onAppMenuCommand((command) => {
      if (command.type === 'openAddSubscription') {
        setShowAddModal(true);
      }
    });
  }, []);

  // Load sidebar width / library / section fold from settings on mount
  useEffect(() => {
    const loadSettings = async () => {
      try {
        const [width, library, sectionFold] = await Promise.all([
          settingsManager.getSidebarWidth(),
          settingsManager.getSidebarLibrary(),
          settingsManager.getSidebarSectionFold(),
        ]);
        setSidebarWidth(width);
        setSidebarLibrary(library);
        setLibraryExpanded(sectionFold.libraryExpanded);
        setStationsExpanded(sectionFold.stationsExpanded);
      } catch (error) {
        console.error('Error loading sidebar width from settings:', error);
      }
    };

    loadSettings();
  }, []);

  const handleOpenAddModal = useCallback(() => setShowAddModal(true), []);
  const handleCloseAddModal = useCallback(() => setShowAddModal(false), []);

  const isInteractiveDragBlockTarget = (target: EventTarget | null): boolean =>
    target instanceof Element
    && target.closest(
      'button, a, input, textarea, select, option, [role="button"], [contenteditable="true"], .sidebar-resize-handle',
    ) !== null;

  const handleWindowDragMouseDown = (event: React.MouseEvent<HTMLElement>) => {
    if (event.button !== 0) {
      return;
    }

    if (isInteractiveDragBlockTarget(event.target)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    const currentWindow = getCurrentWindow();
    if (event.detail === 2) {
      void currentWindow.toggleMaximize();
      return;
    }
    startWindowDrag();
  };

  const syncHoveredSection = useCallback((clientX: number, clientY: number) => {
    lastPointerRef.current = { x: clientX, y: clientY };
    const next = resolveHoveredSidebarSection(clientX, clientY);
    setHoveredSection((current) => (current === next ? current : next));
  }, []);

  const scheduleHoveredSectionSync = useCallback(() => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const point = lastPointerRef.current;
        if (!point) {
          setHoveredSection(null);
          return;
        }
        syncHoveredSection(point.x, point.y);
      });
    });
  }, [syncHoveredSection]);

  const handleNavPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    syncHoveredSection(event.clientX, event.clientY);
  };

  const handleNavPointerLeave = (event: React.PointerEvent<HTMLElement>) => {
    const related = event.relatedTarget;
    if (related instanceof Node && event.currentTarget.contains(related)) {
      return;
    }
    lastPointerRef.current = null;
    setHoveredSection(null);
  };

  const handleNavTransitionEnd = (event: React.TransitionEvent<HTMLElement>) => {
    if (event.propertyName !== 'grid-template-rows' && event.propertyName !== 'flex-grow') {
      return;
    }
    const point = lastPointerRef.current;
    if (!point) {
      setHoveredSection(null);
      return;
    }
    syncHoveredSection(point.x, point.y);
  };

  const handleToggleLibrary = (point: { x: number; y: number }) => {
    abortSidebarListDrag();
    lastPointerRef.current = point;
    setLibraryExpanded((current) => {
      const next = !current;
      void settingsManager.setSidebarSectionFold({ libraryExpanded: next }).catch((error) => {
        console.error('Error saving library section fold:', error);
      });
      return next;
    });
    scheduleHoveredSectionSync();
  };

  const handleToggleStations = (point: { x: number; y: number }) => {
    abortSidebarListDrag();
    lastPointerRef.current = point;
    setStationsExpanded((current) => {
      const next = !current;
      void settingsManager.setSidebarSectionFold({ stationsExpanded: next }).catch((error) => {
        console.error('Error saving stations section fold:', error);
      });
      return next;
    });
    scheduleHoveredSectionSync();
  };

  return (
    <aside
      ref={sidebarRef}
      className="sidebar p-0 u-h-100 sidebar-bg is-flex is-flex-direction-column is-overflow-hidden has-border-right"
      style={{ width: `${sidebarWidth}px` }}
      data-section="sidebar"
      data-component="sidebar"
    >
      {/* Draggable border */}
      <div
        className={`sidebar-resize-handle ${isDragging ? 'is-dragging' : ''}`}
        onMouseDown={handleBorderMouseDown}
        data-action="resize-sidebar"
      />

      <div className="sidebar-body">
        <div
          className="sidebar-top-chrome"
          onMouseDown={handleWindowDragMouseDown}
          data-component="sidebar-top-chrome"
        >
          {/* Widgets aligned with traffic lights. The Feeds title was removed so
              this chrome is only the overlay drag region + refresh/add actions. */}
          <div
            className="sidebar-widgets-container"
            data-component="sidebar-top-widgets"
          >
            <SidebarWidgets onAddFeed={handleOpenAddModal} />
          </div>
        </div>

        {/* Library chrome stays put. Stations, nested station feeds, and
            unstationed feeds share one scroller down to Settings. */}
        <nav
          ref={navRef}
          className="sidebar-content"
          aria-label="Sources"
          data-component="sidebar-nav"
          onKeyDown={(event) => {
            handleSidebarNavKeyDown(event, event.currentTarget);
          }}
          onPointerMove={handleNavPointerMove}
          onPointerLeave={handleNavPointerLeave}
          onTransitionEnd={handleNavTransitionEnd}
        >
          <SidebarGlideHighlight navRef={navRef} />
          {sidebarLibrary.visible && (
            <SidebarSection
              sectionId="library"
              expanded={libraryExpanded}
              pointerInside={hoveredSection === 'library'}
            >
              <SectionTitle
                title={sidebarLibrary.title}
                sectionId="library"
                expanded={libraryExpanded}
                onToggle={handleToggleLibrary}
              />
              <div
                className={`sidebar-section-body${libraryExpanded ? ' is-expanded' : ''}`}
                data-component="sidebar-section-body"
                data-section="library"
              >
                <div className="sidebar-section-body-clip">
                  <SmartViews />
                </div>
              </div>
            </SidebarSection>
          )}

          <SidebarSection
            sectionId="stations"
            expanded={stationsExpanded}
            pointerInside={hoveredSection === 'stations'}
          >
            <SectionTitle
              title="Stations"
              sectionId="stations"
              expanded={stationsExpanded}
              onToggle={handleToggleStations}
            />
            <div
              className={`sidebar-section-body${stationsExpanded ? ' is-expanded' : ''}`}
              data-component="sidebar-section-body"
              data-section="stations"
            >
              <div className="sidebar-section-body-clip">
                <div
                  className="sidebar-nav-body sidebar-scroll-region"
                  data-component="sidebar-nav-body"
                >
                  <TagManager />

                  {sidebarLibrary.visible && (
                    <FeedList
                      showAddModal={showAddModal}
                      onCloseAddModal={handleCloseAddModal}
                    />
                  )}
                </div>
              </div>
            </div>
          </SidebarSection>
        </nav>

        {/* Settings stack + independent SyncIndicator share this bottom row. */}
        <BottomWidget>
          <SidebarSyncStatus />
        </BottomWidget>
      </div>
    </aside>
  );
});
