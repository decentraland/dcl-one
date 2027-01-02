import React, { useCallback } from 'react';
import { Block } from '../../../Block';
import { Label, TextArea } from '../../../ui';
import { InfoTooltip } from '../../../ui/InfoTooltip';
import { useAppDispatch, useAppSelector } from '../../../../redux/hooks';
import {
  getSceneInfoContent,
  saveSceneInfoContent,
  selectSceneInfo,
  setSceneInfoContent,
} from '../../../../redux/data-layer';
import { Loading } from '../../../Loading';
import './SceneInfoInput.css';

const SceneInfoInput: React.FC = () => {
  const dispatch = useAppDispatch();
  const sceneInfo = useAppSelector(selectSceneInfo);

  const handleSceneInfoRefresh = useCallback(() => {
    dispatch(getSceneInfoContent());
  }, []);

  const handleSceneInfoChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const content = e.target.value;
    dispatch(setSceneInfoContent(content)); // Only update local state while editing
  }, []);

  const handleSceneInfoSave = useCallback((e: React.FocusEvent<HTMLTextAreaElement>) => {
    const content = e.target.value;
    dispatch(saveSceneInfoContent(content)); // Save to scene on blur
  }, []);

  return (
    <Block className="SceneCard">
      <Label
        className="SceneCardTitle"
        keepCase
        text={
          <>
            Scene Notes
            <InfoTooltip
              text="The notes show in the Scene Info panel. They support markdown: headings, lists, links, images, videos and more."
              type="help"
              label="About the scene notes"
            />
            {sceneInfo.isLoading && (
              <span className="LoadingContainer">
                <Loading
                  dimmer={false}
                  size="mini"
                />
              </span>
            )}
          </>
        }
      />
      <p className="SceneCardHelp">
        Use this field to leave notes about your scene if it is going to be used as a Template by
        other creators.
      </p>
      <TextArea
        className="SceneInfoInput"
        aria-label="Scene Notes"
        value={sceneInfo.content}
        onFocus={handleSceneInfoRefresh}
        onChange={handleSceneInfoChange}
        onBlur={handleSceneInfoSave}
        placeholder="Write your notes here"
        error={sceneInfo.error || undefined}
      />
    </Block>
  );
};

export default SceneInfoInput;
